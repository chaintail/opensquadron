import ChainCore
import Foundation
import XCTest

private final class ScriptedSendTransport: RpcTransport, @unchecked Sendable {
    typealias Handler = @Sendable (_ endpoint: URL, _ method: String, _ id: JSONValue, _ params: [JSONValue]) async throws -> Data

    private let lock = NSLock()
    private var handler: Handler
    private var primarySends: [(txB64: String, maxRetries: UInt64?)] = []
    private var secondarySends: [(txB64: String, maxRetries: UInt64?)] = []

    init(_ handler: @escaping Handler) {
        self.handler = handler
    }

    func setHandler(_ next: @escaping Handler) {
        lock.withLock { handler = next }
    }

    var primarySendPayloads: [(txB64: String, maxRetries: UInt64?)] {
        lock.withLock { primarySends }
    }

    var secondarySendPayloads: [(txB64: String, maxRetries: UInt64?)] {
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
        let params = parsed["params"]?.arrayValue ?? []

        if method == "sendTransaction" {
            let txB64 = params.first?.stringValue ?? ""
            let maxRetries: UInt64? = params.dropFirst().first?.objectValue?["maxRetries"]?.numberLexeme.flatMap(UInt64.init)
            lock.withLock {
                if endpoint.host == "rpc.beta.test" {
                    secondarySends.append((txB64, maxRetries))
                } else {
                    primarySends.append((txB64, maxRetries))
                }
            }
        }

        let current = lock.withLock { handler }
        return try await current(endpoint, method, id, params)
    }
}

private final class AtomicState<Value>: @unchecked Sendable {
    private let lock = NSLock()
    private var value: Value

    init(_ value: Value) {
        self.value = value
    }

    func withLock<R>(_ body: (inout Value) -> R) -> R {
        lock.withLock { body(&value) }
    }
}

final class TransactionSenderTests: XCTestCase {
    private static let primary = "https://rpc.alpha.example/rpc"
    private static let secondary = "https://rpc.beta.test/rpc"
    private static let sampleSig = Base58.encode(Data(repeating: 0x42, count: 64))
    private static let sampleTxB64: String = {
        var wire = Data([1])
        wire.append(Data(repeating: 0x42, count: 64))
        wire.append(Data([1, 0, 1, 1]))
        wire.append(Data(repeating: 0x11, count: 32))
        wire.append(Data(repeating: 0x22, count: 32))
        wire.append(Data([0]))
        return wire.base64EncodedString()
    }()

    private static func rpcEnvelope(id: JSONValue, result: JSONValue) -> Data {
        StrictJSON.encodeData(.object([
            "jsonrpc": .string("2.0"),
            "id": id,
            "result": result,
        ]), sortedKeys: false)
    }

    private static func statusEnvelope(id: JSONValue, slot: UInt64 = 1_200, status: JSONValue) -> Data {
        rpcEnvelope(
            id: id,
            result: .object([
                "context": .object(["slot": .uint64(slot)]),
                "value": .array([status]),
            ])
        )
    }

    private static func epochEnvelope(id: JSONValue, slot: UInt64, blockHeight: UInt64) -> Data {
        let slotsInEpoch: UInt64 = 432_000
        return rpcEnvelope(
            id: id,
            result: .object([
                "absoluteSlot": .uint64(slot),
                "blockHeight": .uint64(blockHeight),
                "epoch": .uint64(slot / slotsInEpoch),
                "slotIndex": .uint64(slot % slotsInEpoch),
                "slotsInEpoch": .uint64(slotsInEpoch),
            ])
        )
    }

    func testDefaultsMatchWebFixSendConstants() {
        let live = TransactionBroadcastConfig.live
        XCTAssertEqual(live.resendIntervalMs, 2_000)
        XCTAssertEqual(live.confirmTimeoutMs, 120_000)
        XCTAssertEqual(live.pollIntervalMs, 2_000)
        XCTAssertEqual(live.expiryPollIntervalMs, 4_000)
        XCTAssertEqual(live.rpcTimeoutMs, 8_000)
        XCTAssertEqual(TransactionBroadcastConfig.maxExpiryHeightGap, 150)
    }

    func testFirstSendAcceptedAndDroppedLandsOnResendThreeWithIdenticalBytes() async throws {
        struct Script {
            var primaryAttempt = 0
            var secondaryAttempt = 0
            var landed = false
        }
        let state = AtomicState(Script())
        let sig = Self.sampleSig
        let txB64 = Self.sampleTxB64

        let transport = ScriptedSendTransport { endpoint, method, id, _ in
            let isSecondary = endpoint.host == "rpc.beta.test"
            switch method {
            case "sendTransaction":
                if isSecondary {
                    let attempt = state.withLock { s -> Int in
                        s.secondaryAttempt += 1
                        return s.secondaryAttempt
                    }
                    if attempt == 2 {
                        throw RpcError.httpStatus(503)
                    }
                    return Self.rpcEnvelope(id: id, result: .string(sig))
                } else {
                    let attempt = state.withLock { s -> Int in
                        s.primaryAttempt += 1
                        if s.primaryAttempt >= 4 {
                            // Attempt 1 = first send (accepted & dropped), 2 = resend #1, 3 = resend #2, 4 = resend #3 (lands!)
                            s.landed = true
                        }
                        return s.primaryAttempt
                    }
                    if attempt == 2 {
                        throw RpcError.rpcResponse(code: -32005, message: "Node is behind")
                    }
                    return Self.rpcEnvelope(id: id, result: .string(sig))
                }
            case "getSignatureStatuses":
                let isLanded = state.withLock { $0.landed }
                let row: JSONValue = isLanded
                    ? .object([
                        "slot": .uint64(1_205),
                        "confirmations": .uint64(1),
                        "err": .null,
                        "confirmationStatus": .string("confirmed"),
                    ])
                    : .null
                return Self.statusEnvelope(id: id, slot: 1_205, status: row)
            case "getEpochInfo":
                return Self.epochEnvelope(id: id, slot: 1_205, blockHeight: 1_000)
            default:
                throw RpcError.protocolViolation("Unexpected method \(method)")
            }
        }

        let rpc = try SolanaRpcClient(endpoint: Self.primary, verificationEndpoint: Self.secondary, transport: transport)
        let sender = TransactionSender(
            rpc: rpc,
            config: TransactionBroadcastConfig(
                resendIntervalMs: 20,
                confirmTimeoutMs: 3_000,
                pollIntervalMs: 12,
                expiryPollIntervalMs: 24,
                rpcTimeoutMs: 5_000
            )
        )

        let result = try await sender.sendAndConfirm(
            signedB64: txB64,
            signature: sig,
            lastValidBlockHeight: 1_050
        )

        guard case .landed(let status) = result.outcome else {
            return XCTFail("Expected .landed on re-send 3, got \(result.outcome)")
        }
        XCTAssertEqual(status.signature, sig)
        XCTAssertEqual(status.slot, 1_205)
        XCTAssertGreaterThanOrEqual(result.stats.resendRounds, 3)
        XCTAssertGreaterThanOrEqual(result.stats.resendErrors, 2, "Transient re-send errors must be ignored and counted")
        XCTAssertFalse(result.stats.secondaryUnsupported)

        let primaryPayloads = transport.primarySendPayloads
        let secondaryPayloads = transport.secondarySendPayloads
        XCTAssertGreaterThanOrEqual(primaryPayloads.count, 4)
        XCTAssertGreaterThanOrEqual(secondaryPayloads.count, 4)
        XCTAssertTrue(primaryPayloads.allSatisfy { $0.txB64 == txB64 && $0.maxRetries == 0 })
        XCTAssertTrue(secondaryPayloads.allSatisfy { $0.txB64 == txB64 && $0.maxRetries == 0 })

        // Verify re-sending stopped immediately once confirmed.
        let countAfterConfirm = transport.totalSendCount
        try await Task.sleep(nanoseconds: 100_000_000)
        XCTAssertEqual(transport.totalSendCount, countAfterConfirm)
    }

    func testPrimaryRefusesAndSecondaryAcceptsAndSecondaryUnsupportedSkipped() async throws {
        let sig = Self.sampleSig
        let txB64 = Self.sampleTxB64

        // Case 1: Primary refuses round 1 (-32002) while secondary accepts -> round 1 succeeds and confirms.
        do {
            let state = AtomicState(false)
            let transport = ScriptedSendTransport { endpoint, method, id, _ in
                let isSecondary = endpoint.host == "rpc.beta.test"
                switch method {
                case "sendTransaction":
                    if !isSecondary {
                        throw RpcError.rpcResponse(code: -32002, message: "Simulation failed")
                    }
                    state.withLock { $0 = true }
                    return Self.rpcEnvelope(id: id, result: .string(sig))
                case "getSignatureStatuses":
                    let landed = state.withLock { $0 }
                    let row: JSONValue = landed
                        ? .object([
                            "slot": .uint64(1_205),
                            "confirmations": .uint64(1),
                            "err": .null,
                            "confirmationStatus": .string("confirmed"),
                        ])
                        : .null
                    return Self.statusEnvelope(id: id, slot: 1_205, status: row)
                default:
                    throw RpcError.protocolViolation("Unexpected method \(method)")
                }
            }
            let rpc = try SolanaRpcClient(endpoint: Self.primary, verificationEndpoint: Self.secondary, transport: transport)
            let sender = TransactionSender(
                rpc: rpc,
                config: TransactionBroadcastConfig(resendIntervalMs: 20, confirmTimeoutMs: 1_000, pollIntervalMs: 10, expiryPollIntervalMs: 20)
            )

            let sentSig = try await sender.broadcastFirstRound(signedB64: txB64)
            XCTAssertEqual(sentSig, sig)
            let res = try await sender.confirm(signature: sig, lastValidBlockHeight: 1_050, signedB64: txB64)
            guard case .landed = res.outcome else {
                return XCTFail("Expected .landed when secondary accepted round 1, got \(res.outcome)")
            }
            XCTAssertEqual(transport.primarySendPayloads.count, 1)
            XCTAssertEqual(transport.secondarySendPayloads.count, 1)
            XCTAssertEqual(transport.primarySendPayloads[0].txB64, txB64)
            XCTAssertEqual(transport.secondarySendPayloads[0].txB64, txB64)
        }

        // Case 2: Secondary returns -32601 (Method not allowed) -> marked unsupported and never spammed on re-sends.
        do {
            let primaryCount = AtomicState(0)
            let transport = ScriptedSendTransport { endpoint, method, id, _ in
                let isSecondary = endpoint.host == "rpc.beta.test"
                switch method {
                case "sendTransaction":
                    if isSecondary {
                        throw RpcError.rpcResponse(code: -32601, message: "Method not allowed")
                    }
                    primaryCount.withLock { $0 += 1 }
                    return Self.rpcEnvelope(id: id, result: .string(sig))
                case "getSignatureStatuses":
                    let landed = primaryCount.withLock { $0 >= 3 }
                    let row: JSONValue = landed
                        ? .object([
                            "slot": .uint64(1_206),
                            "confirmations": .uint64(1),
                            "err": .null,
                            "confirmationStatus": .string("confirmed"),
                        ])
                        : .null
                    return Self.statusEnvelope(id: id, slot: 1_206, status: row)
                case "getEpochInfo":
                    return Self.epochEnvelope(id: id, slot: 1_206, blockHeight: 1_000)
                default:
                    throw RpcError.protocolViolation("Unexpected method \(method)")
                }
            }
            let rpc = try SolanaRpcClient(endpoint: Self.primary, verificationEndpoint: Self.secondary, transport: transport)
            let sender = TransactionSender(
                rpc: rpc,
                config: TransactionBroadcastConfig(resendIntervalMs: 15, confirmTimeoutMs: 2_000, pollIntervalMs: 10, expiryPollIntervalMs: 20)
            )
            let res = try await sender.sendAndConfirm(signedB64: txB64, signature: sig, lastValidBlockHeight: 1_050)
            guard case .landed = res.outcome else {
                return XCTFail("Expected .landed, got \(res.outcome)")
            }
            XCTAssertGreaterThanOrEqual(transport.primarySendPayloads.count, 3)
            XCTAssertEqual(transport.secondarySendPayloads.count, 1, "Secondary refusing sendTransaction must be skipped on re-sends")
            XCTAssertTrue(res.stats.secondaryUnsupported)
            XCTAssertTrue(sender.isSecondaryUnsupported)
        }
    }

    func testEveryFirstRoundSendFailsClassifiesDefiniteVsAmbiguousWithZeroResends() async throws {
        let txB64 = Self.sampleTxB64

        // Case 1: Primary -32002 + secondary -32601 -> throws primary -32002 definite refusal.
        do {
            let transport = ScriptedSendTransport { endpoint, method, _, _ in
                guard method == "sendTransaction" else {
                    throw RpcError.protocolViolation("Unexpected method \(method)")
                }
                if endpoint.host == "rpc.beta.test" {
                    throw RpcError.rpcResponse(code: -32601, message: "Method not allowed")
                }
                throw RpcError.rpcResponse(code: -32002, message: "Transaction simulation failed")
            }
            let rpc = try SolanaRpcClient(endpoint: Self.primary, verificationEndpoint: Self.secondary, transport: transport)
            let sender = TransactionSender(rpc: rpc)
            do {
                _ = try await sender.sendAndConfirm(signedB64: txB64, signature: Self.sampleSig, lastValidBlockHeight: 1_050)
                XCTFail("Expected definite refusal error")
            } catch let rpcErr as RpcError {
                XCTAssertEqual(rpcErr, .rpcResponse(code: -32002, message: "Transaction simulation failed"))
                XCTAssertTrue(TransactionSender.isDefiniteFirstRoundRefusal(rpcErr))
            }
            XCTAssertEqual(transport.primarySendPayloads.count, 1)
            XCTAssertEqual(transport.secondarySendPayloads.count, 1)
        }

        // Case 2: Primary transport timeout + secondary -32002 -> throws ambiguous transport error (NOT definite refusal).
        do {
            let transport = ScriptedSendTransport { endpoint, method, _, _ in
                guard method == "sendTransaction" else {
                    throw RpcError.protocolViolation("Unexpected method \(method)")
                }
                if endpoint.host == "rpc.beta.test" {
                    throw RpcError.rpcResponse(code: -32002, message: "Simulation failed")
                }
                throw RpcError.transport("Socket read timed out")
            }
            let rpc = try SolanaRpcClient(endpoint: Self.primary, verificationEndpoint: Self.secondary, transport: transport)
            let sender = TransactionSender(rpc: rpc)
            do {
                _ = try await sender.broadcastFirstRound(signedB64: txB64)
                XCTFail("Expected transport error")
            } catch let rpcErr as RpcError {
                XCTAssertEqual(rpcErr, .transport("Socket read timed out"))
                XCTAssertFalse(TransactionSender.isDefiniteFirstRoundRefusal(rpcErr))
            }
        }

        // Case 3: "already been processed" is never a definite refusal.
        let alreadyProcessed = RpcError.rpcResponse(code: -32002, message: "This transaction has already been processed")
        XCTAssertFalse(TransactionSender.isDefiniteSendRefusal(alreadyProcessed))
        XCTAssertFalse(TransactionSender.isDefiniteFirstRoundRefusal(alreadyProcessed))
    }

    func testConfirmedOnFirstPollPerformsNoResends() async throws {
        let sig = Self.sampleSig
        let txB64 = Self.sampleTxB64

        let transport = ScriptedSendTransport { _, method, id, _ in
            switch method {
            case "sendTransaction":
                return Self.rpcEnvelope(id: id, result: .string(sig))
            case "getSignatureStatuses":
                return Self.statusEnvelope(
                    id: id,
                    slot: 1_210,
                    status: .object([
                        "slot": .uint64(1_210),
                        "confirmations": .uint64(1),
                        "err": .null,
                        "confirmationStatus": .string("confirmed"),
                    ])
                )
            default:
                throw RpcError.protocolViolation("Unexpected method \(method)")
            }
        }

        let rpc = try SolanaRpcClient(endpoint: Self.primary, verificationEndpoint: Self.secondary, transport: transport)
        let sender = TransactionSender(
            rpc: rpc,
            config: TransactionBroadcastConfig(resendIntervalMs: 5, confirmTimeoutMs: 1_000, pollIntervalMs: 5, expiryPollIntervalMs: 10)
        )

        let result = try await sender.sendAndConfirm(signedB64: txB64, signature: sig, lastValidBlockHeight: 1_050)
        guard case .landed = result.outcome else {
            return XCTFail("Expected .landed on first poll, got \(result.outcome)")
        }
        XCTAssertEqual(result.stats.resendRounds, 0)
        XCTAssertEqual(result.stats.resendAccepted, 0)
        XCTAssertEqual(result.stats.resendErrors, 0)
        XCTAssertEqual(transport.primarySendPayloads.count, 1)
        XCTAssertEqual(transport.secondarySendPayloads.count, 1)
    }

    func testExpiryOnBothEndpointsStopsResendingAndConfirmCapRunsFinalCheck() async throws {
        let sig = Self.sampleSig
        let txB64 = Self.sampleTxB64

        // Part A: Only one endpoint past lastValidBlockHeight keeps re-sending; once BOTH pass, stops and returns .expired.
        do {
            struct Heights {
                var primary: (slot: UInt64, height: UInt64) = (1_260, 1_060) // past 1_050
                var secondary: (slot: UInt64, height: UInt64) = (1_235, 1_040) // still valid
                var primarySends = 0
            }
            let state = AtomicState(Heights())

            let transport = ScriptedSendTransport { endpoint, method, id, _ in
                let isSecondary = endpoint.host == "rpc.beta.test"
                switch method {
                case "sendTransaction":
                    if !isSecondary {
                        state.withLock { s in
                            s.primarySends += 1
                            if s.primarySends >= 3 {
                                // Advance both endpoints plausibly past lastValidBlockHeight after 2 re-sends.
                                s.primary = (1_265, 1_064)
                                s.secondary = (1_266, 1_065)
                            }
                        }
                    }
                    return Self.rpcEnvelope(id: id, result: .string(sig))
                case "getSignatureStatuses":
                    return Self.statusEnvelope(id: id, slot: 1_266, status: .null)
                case "getEpochInfo":
                    let pair = state.withLock { isSecondary ? $0.secondary : $0.primary }
                    return Self.epochEnvelope(id: id, slot: pair.slot, blockHeight: pair.height)
                default:
                    throw RpcError.protocolViolation("Unexpected method \(method)")
                }
            }

            let rpc = try SolanaRpcClient(endpoint: Self.primary, verificationEndpoint: Self.secondary, transport: transport)
            let sender = TransactionSender(
                rpc: rpc,
                config: TransactionBroadcastConfig(resendIntervalMs: 20, confirmTimeoutMs: 3_000, pollIntervalMs: 12, expiryPollIntervalMs: 20)
            )
            let result = try await sender.sendAndConfirm(signedB64: txB64, signature: sig, lastValidBlockHeight: 1_050)
            guard case .expired(let pH, let sH) = result.outcome else {
                return XCTFail("Expected .expired once both endpoints passed lastValidBlockHeight, got \(result.outcome)")
            }
            XCTAssertEqual(pH, 1_064)
            XCTAssertEqual(sH, 1_065)
            XCTAssertGreaterThanOrEqual(result.stats.resendRounds, 2)
            XCTAssertTrue(transport.primarySendPayloads.allSatisfy { $0.txB64 == txB64 })

            let countAtExpiry = transport.totalSendCount
            try await Task.sleep(nanoseconds: 100_000_000)
            XCTAssertEqual(transport.totalSendCount, countAtExpiry, "Re-sending must stop once expired")
        }

        // Part B: Confirm cap triggers a mandatory final expiry check even when expiryPollIntervalMs has not elapsed.
        do {
            let epochCalls = AtomicState(0)
            let transport = ScriptedSendTransport { _, method, id, _ in
                switch method {
                case "sendTransaction":
                    return Self.rpcEnvelope(id: id, result: .string(sig))
                case "getSignatureStatuses":
                    return Self.statusEnvelope(id: id, slot: 1_270, status: .null)
                case "getEpochInfo":
                    let n = epochCalls.withLock { c -> Int in
                        c += 1
                        return c
                    }
                    // First poll's expiry check (calls 1 & 2) sees valid; final cap check (calls 3 & 4) sees expired!
                    let slot: UInt64 = n <= 2 ? 1_240 : 1_270
                    let height: UInt64 = n <= 2 ? 1_040 : 1_065
                    return Self.epochEnvelope(id: id, slot: slot, blockHeight: height)
                default:
                    throw RpcError.protocolViolation("Unexpected method \(method)")
                }
            }
            let rpc = try SolanaRpcClient(endpoint: Self.primary, verificationEndpoint: Self.secondary, transport: transport)
            let sender = TransactionSender(
                rpc: rpc,
                config: TransactionBroadcastConfig(
                    resendIntervalMs: 40,
                    confirmTimeoutMs: 50,
                    pollIntervalMs: 25,
                    expiryPollIntervalMs: 10_000 // throttled during loop -> only final cap check runs expiry!
                )
            )
            let result = try await sender.sendAndConfirm(signedB64: txB64, signature: sig, lastValidBlockHeight: 1_050)
            guard case .expired(let pH, let sH) = result.outcome else {
                return XCTFail("Expected final cap check to resolve .expired, got \(result.outcome)")
            }
            XCTAssertEqual(pH, 1_065)
            XCTAssertEqual(sH, 1_065)
        }
    }

    func testFailedTransactionStopsAtOnce() async throws {
        let sig = Self.sampleSig
        let txB64 = Self.sampleTxB64

        // Failed on poll #1 -> zero re-sends.
        do {
            let transport = ScriptedSendTransport { _, method, id, _ in
                switch method {
                case "sendTransaction":
                    return Self.rpcEnvelope(id: id, result: .string(sig))
                case "getSignatureStatuses":
                    return Self.statusEnvelope(
                        id: id,
                        slot: 1_220,
                        status: .object([
                            "slot": .uint64(1_220),
                            "confirmations": .uint64(1),
                            "err": .object(["InstructionError": .array([.uint64(0), .string("Custom")])]),
                            "confirmationStatus": .string("confirmed"),
                        ])
                    )
                default:
                    throw RpcError.protocolViolation("Unexpected method \(method)")
                }
            }
            let rpc = try SolanaRpcClient(endpoint: Self.primary, verificationEndpoint: Self.secondary, transport: transport)
            let sender = TransactionSender(
                rpc: rpc,
                config: TransactionBroadcastConfig(resendIntervalMs: 10, confirmTimeoutMs: 2_000, pollIntervalMs: 10, expiryPollIntervalMs: 20)
            )
            let result = try await sender.sendAndConfirm(signedB64: txB64, signature: sig, lastValidBlockHeight: 1_050)
            guard case .failedOnChain(let errMsg, _) = result.outcome else {
                return XCTFail("Expected .failedOnChain, got \(result.outcome)")
            }
            XCTAssertTrue(errMsg.contains("InstructionError"))
            XCTAssertEqual(result.stats.resendRounds, 0)
            XCTAssertEqual(transport.primarySendPayloads.count, 1)
            XCTAssertEqual(transport.secondarySendPayloads.count, 1)
        }

        // Fails after re-send #1 -> stops immediately with zero further re-sends.
        do {
            let primaryCount = AtomicState(0)
            let transport = ScriptedSendTransport { endpoint, method, id, _ in
                let isSecondary = endpoint.host == "rpc.beta.test"
                switch method {
                case "sendTransaction":
                    if !isSecondary {
                        primaryCount.withLock { $0 += 1 }
                    }
                    return Self.rpcEnvelope(id: id, result: .string(sig))
                case "getSignatureStatuses":
                    let failedNow = primaryCount.withLock { $0 >= 2 }
                    let row: JSONValue = failedNow
                        ? .object([
                            "slot": .uint64(1_221),
                            "confirmations": .uint64(1),
                            "err": .string("InsufficientFunds"),
                            "confirmationStatus": .string("confirmed"),
                        ])
                        : .null
                    return Self.statusEnvelope(id: id, slot: 1_221, status: row)
                case "getEpochInfo":
                    return Self.epochEnvelope(id: id, slot: 1_221, blockHeight: 1_000)
                default:
                    throw RpcError.protocolViolation("Unexpected method \(method)")
                }
            }
            let rpc = try SolanaRpcClient(endpoint: Self.primary, verificationEndpoint: Self.secondary, transport: transport)
            let sender = TransactionSender(
                rpc: rpc,
                config: TransactionBroadcastConfig(resendIntervalMs: 25, confirmTimeoutMs: 2_000, pollIntervalMs: 10, expiryPollIntervalMs: 20)
            )
            let result = try await sender.sendAndConfirm(signedB64: txB64, signature: sig, lastValidBlockHeight: 1_050)
            guard case .failedOnChain(let errMsg, _) = result.outcome else {
                return XCTFail("Expected .failedOnChain after re-send 1, got \(result.outcome)")
            }
            XCTAssertTrue(errMsg.contains("InsufficientFunds"))
            let sendsAtFail = transport.totalSendCount
            try await Task.sleep(nanoseconds: 120_000_000)
            XCTAssertEqual(transport.totalSendCount, sendsAtFail, "Must stop re-sending immediately on failed tx")
        }
    }

    func testNoResendAfterCancellation() async throws {
        let sig = Self.sampleSig
        let txB64 = Self.sampleTxB64

        let transport = ScriptedSendTransport { _, method, id, _ in
            switch method {
            case "sendTransaction":
                return Self.rpcEnvelope(id: id, result: .string(sig))
            case "getSignatureStatuses":
                return Self.statusEnvelope(id: id, slot: 1_230, status: .null)
            case "getEpochInfo":
                return Self.epochEnvelope(id: id, slot: 1_230, blockHeight: 1_000)
            default:
                throw RpcError.protocolViolation("Unexpected method \(method)")
            }
        }

        let rpc = try SolanaRpcClient(endpoint: Self.primary, verificationEndpoint: Self.secondary, transport: transport)
        let sender = TransactionSender(
            rpc: rpc,
            config: TransactionBroadcastConfig(resendIntervalMs: 20, confirmTimeoutMs: 10_000, pollIntervalMs: 15, expiryPollIntervalMs: 30)
        )

        let task = Task {
            try await sender.sendAndConfirm(signedB64: txB64, signature: sig, lastValidBlockHeight: 1_050)
        }

        // Wait until at least one re-send round has occurred.
        let waitDeadline = Date().addingTimeInterval(2.0)
        while transport.primarySendPayloads.count < 2 && Date() < waitDeadline {
            try await Task.sleep(nanoseconds: 10_000_000)
        }
        XCTAssertGreaterThanOrEqual(transport.primarySendPayloads.count, 2, "Expected active re-sending before cancel")

        task.cancel()
        do {
            _ = try await task.value
            XCTFail("Expected CancellationError after cancel")
        } catch is CancellationError {
            // Expected.
        }

        let sendsAtCancel = transport.totalSendCount
        try await Task.sleep(nanoseconds: 150_000_000)
        XCTAssertEqual(transport.totalSendCount, sendsAtCancel, "Zero re-sends may occur after cancellation")
        XCTAssertTrue(transport.primarySendPayloads.allSatisfy { $0.txB64 == txB64 })
        XCTAssertTrue(transport.secondarySendPayloads.allSatisfy { $0.txB64 == txB64 })
    }
}
