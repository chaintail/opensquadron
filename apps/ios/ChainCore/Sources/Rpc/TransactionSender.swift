import Dispatch
import Foundation

/// Bounded broadcast, re-send, status polling, and two-endpoint expiry configuration mirroring
/// the web `FIX-SEND` signing engine (`apps/web/src/features/sign/engine.ts` and `live.ts`).
public struct TransactionBroadcastConfig: Equatable, Sendable {
    /// Interval between re-sends of identical signed transaction bytes while awaiting confirmation (2 s).
    public static let defaultResendIntervalMs: Int64 = 2_000
    /// Confirmation ceiling across both endpoints (120 s) plus a mandatory final check.
    public static let defaultConfirmTimeoutMs: Int64 = 120_000
    /// Live poll interval for two-endpoint signature status checks (2 s).
    public static let defaultPollIntervalMs: Int64 = 2_000
    /// Live interval between two-endpoint block-height expiry checks (4 s).
    public static let defaultExpiryPollIntervalMs: Int64 = 4_000
    /// Per-request RPC timeout for broadcast and status/expiry polling (8 s).
    public static let defaultRpcTimeoutMs: Int64 = 8_000
    /// Maximum block-height or slot gap accepted between both endpoints when agreeing on expiry (150).
    public static let maxExpiryHeightGap: UInt64 = BlockhashExpiry.maxSlotGap

    public static let live = TransactionBroadcastConfig()

    public let resendIntervalMs: Int64
    public let confirmTimeoutMs: Int64
    public let pollIntervalMs: Int64
    public let expiryPollIntervalMs: Int64
    public let rpcTimeoutMs: Int64
    public let commitment: Commitment

    public init(
        resendIntervalMs: Int64 = defaultResendIntervalMs,
        confirmTimeoutMs: Int64 = defaultConfirmTimeoutMs,
        pollIntervalMs: Int64 = defaultPollIntervalMs,
        expiryPollIntervalMs: Int64 = defaultExpiryPollIntervalMs,
        rpcTimeoutMs: Int64 = defaultRpcTimeoutMs,
        commitment: Commitment = .confirmed
    ) {
        self.resendIntervalMs = max(1, resendIntervalMs)
        self.confirmTimeoutMs = max(0, confirmTimeoutMs)
        self.pollIntervalMs = max(1, pollIntervalMs)
        self.expiryPollIntervalMs = max(1, expiryPollIntervalMs)
        self.rpcTimeoutMs = max(0, rpcTimeoutMs)
        self.commitment = commitment
    }
}

/// Counters recorded during bounded re-broadcast while awaiting confirmation.
public struct TransactionBroadcastStats: Equatable, Sendable {
    /// Number of re-send rounds attempted after the first send.
    public let resendRounds: Int
    /// Number of individual endpoint re-send attempts accepted after the first send.
    public let resendAccepted: Int
    /// Number of re-send errors ignored after the first send (counted, never shown).
    public let resendErrors: Int
    /// True when the secondary endpoint refused `sendTransaction` as unsupported and was skipped thereafter.
    public let secondaryUnsupported: Bool

    public static let empty = TransactionBroadcastStats(
        resendRounds: 0,
        resendAccepted: 0,
        resendErrors: 0,
        secondaryUnsupported: false
    )

    public init(
        resendRounds: Int,
        resendAccepted: Int,
        resendErrors: Int,
        secondaryUnsupported: Bool
    ) {
        self.resendRounds = resendRounds
        self.resendAccepted = resendAccepted
        self.resendErrors = resendErrors
        self.secondaryUnsupported = secondaryUnsupported
    }
}

/// Dual-endpoint signature confirmation and expiry decision produced by `TransactionSender`.
public enum TransactionConfirmationOutcome: Equatable, Sendable {
    case landed(RpcSignatureStatus)
    case failedOnChain(message: String, status: RpcSignatureStatus)
    case expired(primaryBlockHeight: UInt64, secondaryBlockHeight: UInt64)
    /// One endpoint returned a finalized status while the other returned nil after both agreed that
    /// `lastValidBlockHeight` has passed (asymmetric history pruning, AND-09). Settled only after
    /// a two-endpoint verified proposal read.
    case staleAsymmetric(observedStatus: RpcSignatureStatus, primaryBlockHeight: UInt64, secondaryBlockHeight: UInt64)
    /// Endpoints disagreed, returned implausible block heights, or the transaction has neither
    /// landed nor expired within the confirmation bound (`reason` is `"unknown, ask again"`).
    case unknown(reason: String)
}

/// Combined confirmation decision and re-broadcast telemetry.
public struct TransactionConfirmationResult: Equatable, Sendable {
    public let outcome: TransactionConfirmationOutcome
    public let stats: TransactionBroadcastStats

    public init(outcome: TransactionConfirmationOutcome, stats: TransactionBroadcastStats) {
        self.outcome = outcome
        self.stats = stats
    }
}

/// Sends identical pre-signed wire transaction bytes to the primary endpoint and, when it accepts
/// `sendTransaction`, to the secondary endpoint, then re-sends those exact bytes on a bounded
/// interval (default 2 s) until two-endpoint status confirms, fails, expires past
/// `lastValidBlockHeight`, reaches the bounded confirm cap (default 120 s plus final check), or
/// the task is cancelled. Never re-signs and never mutates the transaction bytes.
public final class TransactionSender: @unchecked Sendable {
    private static let maxTrackedSignatures = 64

    private static let unsupportedPattern = try! NSRegularExpression(
        pattern: "method not (?:found|allowed)|sendTransaction.*(?:disabled|not supported|forbidden|refused)",
        options: [.caseInsensitive]
    )
    private static let alreadyProcessedPattern = try! NSRegularExpression(
        pattern: "already\\s+been\\s+processed",
        options: [.caseInsensitive]
    )

    public let rpc: SolanaRpcClient
    public let config: TransactionBroadcastConfig

    private let monotonicNowMs: @Sendable () -> Int64
    private let sleepNanoseconds: @Sendable (UInt64) async throws -> Void
    private let stateLock = NSLock()
    private var secondaryUnsupportedFlag = false
    private var previousHeightsBySignature: [String: (EndpointHeightReading, EndpointHeightReading)] = [:]

    public init(
        rpc: SolanaRpcClient,
        config: TransactionBroadcastConfig = .live,
        monotonicNowMs: @escaping @Sendable () -> Int64 = {
            Int64(DispatchTime.now().uptimeNanoseconds / 1_000_000)
        },
        sleepNanoseconds: @escaping @Sendable (UInt64) async throws -> Void = { ns in
            try await Task.sleep(nanoseconds: ns)
        }
    ) {
        self.rpc = rpc
        self.config = config
        self.monotonicNowMs = monotonicNowMs
        self.sleepNanoseconds = sleepNanoseconds
    }

    public var isSecondaryUnsupported: Bool {
        stateLock.withLock { secondaryUnsupportedFlag }
    }

    // MARK: - Error Classification (Parity with web FIX-SEND)

    /// True when an endpoint explicitly refuses `sendTransaction` as an unsupported or disallowed
    /// method (JSON-RPC `-32601`, HTTP 401/403/405, or unsupported-method message).
    public static func isSendMethodUnsupported(_ error: Error) -> Bool {
        if let rpcErr = error as? RpcError {
            switch rpcErr {
            case .rpcResponse(let code, let message):
                if code == -32601 { return true }
                if matches(unsupportedPattern, in: message) { return true }
            case .httpStatus(let status):
                if status == 401 || status == 403 || status == 405 { return true }
            default:
                break
            }
        }
        return matches(unsupportedPattern, in: error.localizedDescription)
    }

    /// True only when an RPC returned an explicit non-retryable preflight/validation JSON-RPC error
    /// proving the transaction was refused before broadcast (never timeouts, network drops, HTTP 5xx,
    /// node-behind `-32005`, or "already been processed").
    public static func isDefiniteSendRefusal(_ error: Error) -> Bool {
        guard let rpcErr = error as? RpcError,
              case .rpcResponse(let code, let message) = rpcErr
        else {
            return false
        }
        guard code == -32002 || code == -32003 || code == -32602 || code == -32601 else {
            return false
        }
        if matches(alreadyProcessedPattern, in: message) {
            return false
        }
        return true
    }

    /// True when a thrown error from `broadcastFirstRound` proves every attempted endpoint
    /// definitively refused or disallowed `sendTransaction` without ambiguous network delivery.
    public static func isDefiniteFirstRoundRefusal(_ error: Error) -> Bool {
        isDefiniteSendRefusal(error) || isSendMethodUnsupported(error)
    }

    private static func isMethodNotFoundCode(_ error: Error) -> Bool {
        guard let rpcErr = error as? RpcError,
              case .rpcResponse(let code, _) = rpcErr
        else {
            return false
        }
        return code == -32601
    }

    private static func matches(_ regex: NSRegularExpression, in text: String) -> Bool {
        let range = NSRange(text.startIndex..<text.endIndex, in: text)
        return regex.firstMatch(in: text, options: [], range: range) != nil
    }

    // MARK: - First-Round Dual-Endpoint Broadcast

    /// Sends identical signed wire bytes (`maxRetries: 0`) to the primary endpoint and, when
    /// configured and not previously marked unsupported, concurrently to the secondary endpoint.
    ///
    /// Succeeds as soon as either endpoint accepts `sendTransaction`. If secondary refuses
    /// `sendTransaction` as unsupported, it is skipped on subsequent re-sends. If every attempted
    /// endpoint fails, prefers throwing a definite preflight refusal only when every endpoint
    /// returned a definite refusal/unsupported error; otherwise throws the ambiguous failure.
    public func broadcastFirstRound(signedB64: String) async throws -> String {
        let trySecondary = rpc.verificationEndpoint != nil && !isSecondaryUnsupported
        let (primaryResult, secondaryResult) = try await sendToBoth(
            signedB64: signedB64,
            trySecondary: trySecondary
        )

        if case .failure(let secondaryErr) = secondaryResult, Self.isSendMethodUnsupported(secondaryErr) {
            markSecondaryUnsupported()
        }

        if case .success(let primarySig) = primaryResult {
            return primarySig
        }
        if case .success(let secondarySig) = secondaryResult {
            return secondarySig
        }

        guard case .failure(let primaryErr) = primaryResult else {
            throw RpcError.transport("Broadcast failed without an error")
        }
        guard case .failure(let secondaryErr) = secondaryResult else {
            throw primaryErr
        }

        let primaryDefinite = Self.isDefiniteSendRefusal(primaryErr) || Self.isSendMethodUnsupported(primaryErr)
        let secondaryDefinite = Self.isDefiniteSendRefusal(secondaryErr) || Self.isSendMethodUnsupported(secondaryErr)
        if primaryDefinite && secondaryDefinite {
            if Self.isDefiniteSendRefusal(primaryErr) && !Self.isMethodNotFoundCode(primaryErr) {
                throw primaryErr
            }
            if Self.isDefiniteSendRefusal(secondaryErr) && !Self.isMethodNotFoundCode(secondaryErr) {
                throw secondaryErr
            }
            throw primaryErr
        }
        throw !primaryDefinite ? primaryErr : secondaryErr
    }

    // MARK: - Single-Shot Two-Endpoint Status Checks (Preserves AND-07, AND-09, AND-12)

    /// Performs one two-endpoint signature check plus two-endpoint blockhash expiry check and
    /// mandatory post-expiry signature re-check.
    public func checkStatusOnce(
        signature: String,
        lastValidBlockHeight: UInt64
    ) async throws -> TransactionConfirmationOutcome {
        var everConfirmedOrFailed = false
        let eval = try await pollPairOnce(
            signature: signature,
            everConfirmedOrFailed: &everConfirmedOrFailed
        )
        switch eval {
        case .decided(let outcome):
            clearTrackedHeights(for: signature)
            return outcome
        case .undecided:
            return .unknown(reason: BlockhashExpiry.unknownReason)
        case .bothMissing, .singleFinalized:
            if let expiredOutcome = try await checkExpiredAndRecheck(
                signature: signature,
                lastValidBlockHeight: lastValidBlockHeight,
                everConfirmedOrFailed: &everConfirmedOrFailed
            ) {
                return expiredOutcome
            }
            return .unknown(reason: BlockhashExpiry.unknownReason)
        }
    }

    /// Dual-endpoint signature check without block-height expiry (used to reconcile unreadable
    /// pending submission records or confirm preflight refusal, AND-12).
    public func checkStatusWithoutExpiry(
        signature: String
    ) async throws -> TransactionConfirmationOutcome {
        var everConfirmedOrFailed = false
        let eval = try await pollPairOnce(
            signature: signature,
            everConfirmedOrFailed: &everConfirmedOrFailed
        )
        if case .decided(let outcome) = eval {
            return outcome
        }
        return .unknown(reason: BlockhashExpiry.unknownReason)
    }

    // MARK: - Bounded Confirmation + Re-Broadcast Loop

    /// Polls both independent endpoints until `signature` is confirmed, failed on-chain, expired by
    /// the two-endpoint blockhash expiry rule, or hits `config.confirmTimeoutMs` (plus a final check).
    ///
    /// When `signedB64` is provided and the first immediate status poll does not already decide the
    /// transaction, concurrently re-sends those exact `signedB64` bytes every
    /// `config.resendIntervalMs` to primary (and secondary while supported). Re-send errors are
    /// ignored and counted. Stops re-sending immediately on any terminal outcome, deadline, or
    /// task cancellation.
    public func confirm(
        signature: String,
        lastValidBlockHeight: UInt64,
        signedB64: String? = nil
    ) async throws -> TransactionConfirmationResult {
        try Task.checkCancellation()

        let startMs = monotonicNowMs()
        let deadlineMs = startMs + config.confirmTimeoutMs
        let statsBox = BroadcastStatsBox(secondaryUnsupported: isSecondaryUnsupported)
        var everConfirmedOrFailed = false
        var lastExpiryCheckAtMs: Int64? = nil

        // Poll #1 immediately before starting any re-send timer so a transaction that confirms or
        // fails on the first poll triggers zero re-sends.
        let firstEval = try await pollPairOnce(
            signature: signature,
            everConfirmedOrFailed: &everConfirmedOrFailed
        )
        switch firstEval {
        case .decided(let outcome):
            clearTrackedHeights(for: signature)
            return TransactionConfirmationResult(
                outcome: outcome,
                stats: statsBox.snapshot(secondaryUnsupported: isSecondaryUnsupported)
            )
        case .bothMissing, .singleFinalized:
            if !everConfirmedOrFailed || firstEval.isSingleFinalized {
                lastExpiryCheckAtMs = monotonicNowMs()
                if let expiredOutcome = try await checkExpiredAndRecheck(
                    signature: signature,
                    lastValidBlockHeight: lastValidBlockHeight,
                    everConfirmedOrFailed: &everConfirmedOrFailed
                ) {
                    return TransactionConfirmationResult(
                        outcome: expiredOutcome,
                        stats: statsBox.snapshot(secondaryUnsupported: isSecondaryUnsupported)
                    )
                }
            }
        case .undecided:
            break
        }

        if monotonicNowMs() >= deadlineMs {
            return TransactionConfirmationResult(
                outcome: .unknown(reason: BlockhashExpiry.unknownReason),
                stats: statsBox.snapshot(secondaryUnsupported: isSecondaryUnsupported)
            )
        }

        // Launch bounded re-broadcast only after poll #1 left the transaction pending.
        let stopFlag = StopFlag()
        let rebroadcastTask: Task<Void, Never>?
        if let signedB64 {
            rebroadcastTask = Task { [weak self] in
                guard let self else { return }
                while !Task.isCancelled && !stopFlag.isStopped {
                    do {
                        try await self.sleepMs(self.config.resendIntervalMs)
                    } catch {
                        break
                    }
                    if Task.isCancelled || stopFlag.isStopped {
                        break
                    }
                    await self.performResendRound(
                        signedB64: signedB64,
                        stopFlag: stopFlag,
                        statsBox: statsBox
                    )
                }
            }
        } else {
            rebroadcastTask = nil
        }

        do {
            let outcome: TransactionConfirmationOutcome = try await withTaskCancellationHandler {
                while true {
                    try Task.checkCancellation()
                    let nowMs = monotonicNowMs()
                    let remainingMs = max(0, deadlineMs - nowMs)
                    let waitMs = min(config.pollIntervalMs, remainingMs)
                    if waitMs > 0 {
                        try await sleepMs(waitMs)
                    }
                    try Task.checkCancellation()

                    let eval = try await pollPairOnce(
                        signature: signature,
                        everConfirmedOrFailed: &everConfirmedOrFailed
                    )
                    var checkedExpiryThisIteration = false

                    switch eval {
                    case .decided(let decided):
                        clearTrackedHeights(for: signature)
                        return decided
                    case .bothMissing, .singleFinalized:
                        let currentNow = monotonicNowMs()
                        let shouldCheckExpiry = lastExpiryCheckAtMs == nil
                            || (currentNow - (lastExpiryCheckAtMs ?? 0)) >= config.expiryPollIntervalMs
                        if shouldCheckExpiry && (!everConfirmedOrFailed || eval.isSingleFinalized) {
                            lastExpiryCheckAtMs = currentNow
                            checkedExpiryThisIteration = true
                            if let expiredOutcome = try await checkExpiredAndRecheck(
                                signature: signature,
                                lastValidBlockHeight: lastValidBlockHeight,
                                everConfirmedOrFailed: &everConfirmedOrFailed
                            ) {
                                return expiredOutcome
                            }
                        }
                    case .undecided:
                        break
                    }

                    if monotonicNowMs() >= deadlineMs {
                        // Confirm cap reached: run one final expiry + signature check if not already
                        // performed on this iteration so expired states resolve within the cap.
                        if !checkedExpiryThisIteration {
                            if !everConfirmedOrFailed || eval.isSingleFinalized {
                                if let finalOutcome = try await checkExpiredAndRecheck(
                                    signature: signature,
                                    lastValidBlockHeight: lastValidBlockHeight,
                                    everConfirmedOrFailed: &everConfirmedOrFailed
                                ) {
                                    return finalOutcome
                                }
                            } else if case .decided(let finalDecided) = try await pollPairOnce(
                                signature: signature,
                                everConfirmedOrFailed: &everConfirmedOrFailed
                            ) {
                                clearTrackedHeights(for: signature)
                                return finalDecided
                            }
                        }
                        return .unknown(reason: BlockhashExpiry.unknownReason)
                    }
                }
            } onCancel: {
                stopFlag.stop()
                rebroadcastTask?.cancel()
            }

            stopFlag.stop()
            rebroadcastTask?.cancel()
            await rebroadcastTask?.value
            return TransactionConfirmationResult(
                outcome: outcome,
                stats: statsBox.snapshot(secondaryUnsupported: isSecondaryUnsupported)
            )
        } catch {
            stopFlag.stop()
            rebroadcastTask?.cancel()
            await rebroadcastTask?.value
            throw error
        }
    }

    /// Convenience helper combining `broadcastFirstRound` and `confirm` with re-sending for
    /// identical signed bytes. Throws round-1 errors directly without re-sending.
    public func sendAndConfirm(
        signedB64: String,
        signature: String,
        lastValidBlockHeight: UInt64
    ) async throws -> TransactionConfirmationResult {
        _ = try await broadcastFirstRound(signedB64: signedB64)
        return try await confirm(
            signature: signature,
            lastValidBlockHeight: lastValidBlockHeight,
            signedB64: signedB64
        )
    }

    // MARK: - Internal Helpers

    private enum StatusPairEvaluation {
        case decided(TransactionConfirmationOutcome)
        case bothMissing
        case singleFinalized(RpcSignatureStatus)
        case undecided

        var isSingleFinalized: Bool {
            if case .singleFinalized = self { return true }
            return false
        }
    }

    private struct PerEndpointStatusBox: Sendable {
        let primary: Result<RpcSignatureStatus?, Error>
        let secondary: Result<RpcSignatureStatus?, Error>
        let endpoints: [String]
    }

    private struct ExpiryCheckBox: Sendable {
        let decision: BlockhashExpiryDecision
        let primaryHeight: EndpointHeightReading?
        let secondaryHeight: EndpointHeightReading?
    }

    private func performResendRound(
        signedB64: String,
        stopFlag: StopFlag,
        statsBox: BroadcastStatsBox
    ) async {
        guard !Task.isCancelled && !stopFlag.isStopped else { return }
        let trySecondary = rpc.verificationEndpoint != nil && !isSecondaryUnsupported

        // A status poll can confirm the landing round while its HTTP requests
        // are in flight. Count the attempt even when confirmation cancels them.
        statsBox.recordRoundStarted()
        let pair: (primary: Result<String, Error>, secondary: Result<String, Error>?)
        do {
            pair = try await sendToBoth(signedB64: signedB64, trySecondary: trySecondary)
        } catch {
            // Task cancelled during re-send: exit silently without counting cancellation as an RPC error.
            return
        }

        switch pair.primary {
        case .success:
            statsBox.recordAccepted()
        case .failure(let err):
            if !(err is CancellationError) {
                statsBox.recordError()
            }
        }

        if let secondary = pair.secondary {
            switch secondary {
            case .success:
                statsBox.recordAccepted()
            case .failure(let err):
                if !(err is CancellationError) {
                    statsBox.recordError()
                    if Self.isSendMethodUnsupported(err) {
                        markSecondaryUnsupported()
                        statsBox.markSecondaryUnsupported()
                    }
                }
            }
        }
    }

    private func sendToBoth(
        signedB64: String,
        trySecondary: Bool
    ) async throws -> (primary: Result<String, Error>, secondary: Result<String, Error>?) {
        try Task.checkCancellation()
        let options = SendOptions(maxRetries: 0)
        if !trySecondary {
            do {
                let sig = try await withTimeout(timeoutMs: config.rpcTimeoutMs) { [rpc] in
                    try await rpc.send(txB64: signedB64, options: options)
                }
                return (.success(sig), nil)
            } catch let cancelled as CancellationError {
                throw cancelled
            } catch {
                return (.failure(error), nil)
            }
        }

        async let primaryTask: Result<String, Error> = { [rpc, timeoutMs = config.rpcTimeoutMs] in
            do {
                let sig = try await Self.runWithTimeout(timeoutMs: timeoutMs) {
                    try await rpc.send(txB64: signedB64, options: options)
                }
                return .success(sig)
            } catch {
                return .failure(error)
            }
        }()

        async let secondaryTask: Result<String, Error>? = { [rpc, timeoutMs = config.rpcTimeoutMs] in
            do {
                let maybeSig: String? = try await Self.runWithTimeout(timeoutMs: timeoutMs) {
                    try await rpc.sendToSecondary(txB64: signedB64, options: options)
                }
                guard let sig = maybeSig else {
                    return nil
                }
                return .success(sig)
            } catch {
                return .failure(error)
            }
        }()

        let primaryResult = await primaryTask
        let secondaryResult = await secondaryTask
        if Task.isCancelled {
            throw CancellationError()
        }
        if case .failure(let err) = primaryResult, err is CancellationError {
            throw err
        }
        if case .failure(let err) = secondaryResult, err is CancellationError {
            throw err
        }
        return (primaryResult, secondaryResult)
    }

    private func pollPairOnce(
        signature: String,
        everConfirmedOrFailed: inout Bool
    ) async throws -> StatusPairEvaluation {
        try Task.checkCancellation()
        let perEndpoint: PerEndpointStatusBox
        do {
            perEndpoint = try await withTimeout(timeoutMs: config.rpcTimeoutMs) { [rpc] in
                let raw = try await rpc.readSignatureStatusPerEndpoint(signature)
                return PerEndpointStatusBox(primary: raw.primary, secondary: raw.secondary, endpoints: raw.endpoints)
            }
        } catch let cancelled as CancellationError {
            throw cancelled
        } catch {
            return .undecided
        }

        if case .success(let primaryStatus) = perEndpoint.primary,
           Self.isConfirmedOrFailed(primaryStatus)
        {
            everConfirmedOrFailed = true
        }
        if case .success(let secondaryStatus) = perEndpoint.secondary,
           Self.isConfirmedOrFailed(secondaryStatus)
        {
            everConfirmedOrFailed = true
        }

        guard case .success(let first) = perEndpoint.primary,
              case .success(let second) = perEndpoint.secondary
        else {
            return .undecided
        }

        let pair = VerifiedSignatureStatusPair(
            primary: first,
            secondary: second,
            endpoints: perEndpoint.endpoints
        )
        return Self.evaluateStatusPair(pair)
    }

    private func checkExpiredAndRecheck(
        signature: String,
        lastValidBlockHeight: UInt64,
        everConfirmedOrFailed: inout Bool
    ) async throws -> TransactionConfirmationOutcome? {
        try Task.checkCancellation()
        let previous = trackedHeights(for: signature)
        let expiryBox: ExpiryCheckBox
        do {
            expiryBox = try await withTimeout(timeoutMs: config.rpcTimeoutMs) { [rpc, commitment = config.commitment] in
                let res = try await rpc.checkBlockhashExpiry(
                    lastValidBlockHeight: lastValidBlockHeight,
                    commitment: commitment,
                    previousFirst: previous?.0,
                    previousSecond: previous?.1
                )
                return ExpiryCheckBox(
                    decision: res.decision,
                    primaryHeight: res.agreedReadings?.0,
                    secondaryHeight: res.agreedReadings?.1
                )
            }
        } catch let cancelled as CancellationError {
            throw cancelled
        } catch {
            return nil
        }

        if let firstHeight = expiryBox.primaryHeight, let secondHeight = expiryBox.secondaryHeight {
            saveTrackedHeights((firstHeight, secondHeight), for: signature)
        }
        guard case .expired(_, let primaryHeight, let secondaryHeight, _, _, _) = expiryBox.decision else {
            return nil
        }

        // Re-read signature status on both independent endpoints AFTER confirming block height
        // passed lastValidBlockHeight so a transaction that landed at the boundary is never
        // misclassified as expired.
        let recheck = try await pollPairOnce(
            signature: signature,
            everConfirmedOrFailed: &everConfirmedOrFailed
        )
        switch recheck {
        case .decided(let outcome):
            clearTrackedHeights(for: signature)
            return outcome
        case .bothMissing:
            guard !everConfirmedOrFailed else { return nil }
            clearTrackedHeights(for: signature)
            return .expired(primaryBlockHeight: primaryHeight, secondaryBlockHeight: secondaryHeight)
        case .singleFinalized(let observed):
            clearTrackedHeights(for: signature)
            return .staleAsymmetric(
                observedStatus: observed,
                primaryBlockHeight: primaryHeight,
                secondaryBlockHeight: secondaryHeight
            )
        case .undecided:
            return nil
        }
    }

    private static func isConfirmedOrFailed(_ status: RpcSignatureStatus?) -> Bool {
        guard let status else { return false }
        if status.err != nil { return true }
        return status.confirmationStatus == .confirmed || status.confirmationStatus == .finalized
    }

    private static func evaluateStatusPair(_ pair: VerifiedSignatureStatusPair) -> StatusPairEvaluation {
        switch (pair.primary, pair.secondary) {
        case (nil, nil):
            return .bothMissing
        case (let first?, nil):
            return first.confirmationStatus == .finalized ? .singleFinalized(first) : .undecided
        case (nil, let second?):
            return second.confirmationStatus == .finalized ? .singleFinalized(second) : .undecided
        case (let first?, let second?):
            let firstConfirmed = first.confirmationStatus == .confirmed || first.confirmationStatus == .finalized
            let secondConfirmed = second.confirmationStatus == .confirmed || second.confirmationStatus == .finalized
            guard firstConfirmed && secondConfirmed && first.slot == second.slot else {
                return .undecided
            }
            if first.err == nil && second.err == nil {
                return .decided(.landed(first))
            }
            if let firstErr = first.err, second.err != nil {
                return .decided(.failedOnChain(message: firstErr, status: first))
            }
            return .undecided
        }
    }

    private func sleepMs(_ ms: Int64) async throws {
        guard ms > 0 else { return }
        let clamped = UInt64(ms)
        let ns = clamped.multipliedReportingOverflow(by: 1_000_000)
        try await sleepNanoseconds(ns.overflow ? UInt64.max : ns.partialValue)
    }

    private func withTimeout<T: Sendable>(
        timeoutMs: Int64,
        operation: @escaping @Sendable () async throws -> T
    ) async throws -> T {
        try await Self.runWithTimeout(timeoutMs: timeoutMs, operation: operation)
    }

    private static func runWithTimeout<T: Sendable>(
        timeoutMs: Int64,
        operation: @escaping @Sendable () async throws -> T
    ) async throws -> T {
        guard timeoutMs > 0 else {
            return try await operation()
        }
        let timeoutNs = UInt64(timeoutMs).multipliedReportingOverflow(by: 1_000_000)
        let ns = timeoutNs.overflow ? UInt64.max : timeoutNs.partialValue
        return try await withThrowingTaskGroup(of: T.self) { group in
            group.addTask {
                try await operation()
            }
            group.addTask {
                try await Task.sleep(nanoseconds: ns)
                throw RpcError.transport("RPC request timed out after \(timeoutMs) ms")
            }
            defer { group.cancelAll() }
            guard let first = try await group.next() else {
                throw CancellationError()
            }
            return first
        }
    }

    private func markSecondaryUnsupported() {
        stateLock.withLock { secondaryUnsupportedFlag = true }
    }

    private func trackedHeights(for signature: String) -> (EndpointHeightReading, EndpointHeightReading)? {
        stateLock.withLock { previousHeightsBySignature[signature] }
    }

    private func saveTrackedHeights(
        _ readings: (EndpointHeightReading, EndpointHeightReading),
        for signature: String
    ) {
        stateLock.withLock {
            if previousHeightsBySignature.count >= Self.maxTrackedSignatures,
               previousHeightsBySignature[signature] == nil
            {
                previousHeightsBySignature.removeAll()
            }
            previousHeightsBySignature[signature] = readings
        }
    }

    private func clearTrackedHeights(for signature: String) {
        stateLock.withLock {
            _ = previousHeightsBySignature.removeValue(forKey: signature)
        }
    }
}

private final class StopFlag: @unchecked Sendable {
    private let lock = NSLock()
    private var stopped = false

    var isStopped: Bool {
        lock.withLock { stopped }
    }

    func stop() {
        lock.withLock { stopped = true }
    }
}

private final class BroadcastStatsBox: @unchecked Sendable {
    private let lock = NSLock()
    private var resendRounds = 0
    private var resendAccepted = 0
    private var resendErrors = 0
    private var secondaryUnsupported: Bool

    init(secondaryUnsupported: Bool) {
        self.secondaryUnsupported = secondaryUnsupported
    }

    func recordRoundStarted() {
        lock.withLock { resendRounds += 1 }
    }

    func recordAccepted() {
        lock.withLock { resendAccepted += 1 }
    }

    func recordError() {
        lock.withLock { resendErrors += 1 }
    }

    func markSecondaryUnsupported() {
        lock.withLock { secondaryUnsupported = true }
    }

    func snapshot(secondaryUnsupported latestUnsupported: Bool) -> TransactionBroadcastStats {
        lock.withLock {
            TransactionBroadcastStats(
                resendRounds: resendRounds,
                resendAccepted: resendAccepted,
                resendErrors: resendErrors,
                secondaryUnsupported: secondaryUnsupported || latestUnsupported
            )
        }
    }
}
