import ChainCore
import Foundation

/// Errors thrown while preparing a verified signing transaction.
public enum SignPrepareError: Error, Equatable, LocalizedError, Sendable {
    case endpointMismatch(endpoints: [String])
    case executeCheckFailed(String)
    case timeLockNotReleased(releaseAtChainMs: Int64)
    case refused(String)
    case failed(String)

    public var errorDescription: String? {
        switch self {
        case .endpointMismatch:
            return "Endpoints disagree. Nothing to sign."
        case .executeCheckFailed(let detail):
            return detail
        case .timeLockNotReleased:
            return "Proposal time lock has not expired."
        case .refused(let detail), .failed(let detail):
            return detail
        }
    }
}

/// Locally built unsigned transaction together with execute-gate status and two-endpoint
/// confirmed `lastValidBlockHeight` (AND-07).
public struct PreparedSigningTransaction: Equatable, Sendable {
    public let transaction: UnsignedTransaction
    public let executeChecked: Bool
    public let lastValidBlockHeight: UInt64

    public init(
        transaction: UnsignedTransaction,
        executeChecked: Bool,
        lastValidBlockHeight: UInt64
    ) {
        self.transaction = transaction
        self.executeChecked = executeChecked
        self.lastValidBlockHeight = lastValidBlockHeight
    }
}

/// Dual-endpoint signature settlement outcome (AND-07, AND-09, AND-12).
public enum SignatureCheckOutcome: Equatable, Sendable {
    case landed(RpcSignatureStatus)
    case failedOnChain(message: String, status: RpcSignatureStatus)
    case expired(primaryBlockHeight: UInt64, secondaryBlockHeight: UInt64)
    /// One endpoint returned a finalized status while the other returned nil after both agreed that
    /// `lastValidBlockHeight` has passed (asymmetric history pruning, AND-09). Settled only after
    /// a two-endpoint verified proposal read.
    case staleAsymmetric(observedStatus: RpcSignatureStatus, primaryBlockHeight: UInt64, secondaryBlockHeight: UInt64)
    /// Endpoints disagreed, returned implausible block heights, or the transaction has neither
    /// landed nor expired yet (`reason` is `"unknown, ask again"`).
    case unknown(reason: String)
}

/// Device-side signing backend boundary: verified reads, local tx build, simulation gate, broadcast,
/// confirmation and keeper settlement status.
public protocol SignChainBackend: Sendable {
    func readProposal(multisig: String, index: String) async throws -> SignReadOutcome
    func prepareTransaction(
        action: SignSheetAction,
        read: VerifiedSigningRead,
        member: String
    ) async throws -> (transaction: UnsignedTransaction, executeChecked: Bool)
    func prepareTransactionWithExpiry(
        action: SignSheetAction,
        read: VerifiedSigningRead,
        member: String
    ) async throws -> PreparedSigningTransaction
    func sendSignedTransaction(_ signedB64: String) async throws -> String
    func confirmSignature(_ signature: String) async throws -> RpcSignatureStatus
    func checkSignatureStatus(
        _ signature: String,
        lastValidBlockHeight: UInt64
    ) async throws -> SignatureCheckOutcome
    func checkSignatureStatusWithoutExpiry(_ signature: String) async throws -> SignatureCheckOutcome
    func confirmSignatureWithExpiry(
        _ signature: String,
        lastValidBlockHeight: UInt64
    ) async throws -> SignatureCheckOutcome
    func fetchSettlement(multisig: String, index: String) async throws -> Settlement?
}

public extension SignChainBackend {
    func prepareTransactionWithExpiry(
        action: SignSheetAction,
        read: VerifiedSigningRead,
        member: String
    ) async throws -> PreparedSigningTransaction {
        let built = try await prepareTransaction(action: action, read: read, member: member)
        return PreparedSigningTransaction(
            transaction: built.transaction,
            executeChecked: built.executeChecked,
            lastValidBlockHeight: 0
        )
    }

    func checkSignatureStatus(
        _ signature: String,
        lastValidBlockHeight: UInt64
    ) async throws -> SignatureCheckOutcome {
        let status = try await confirmSignature(signature)
        if let err = status.err {
            return .failedOnChain(message: err, status: status)
        }
        return .landed(status)
    }

    func checkSignatureStatusWithoutExpiry(_ signature: String) async throws -> SignatureCheckOutcome {
        let status = try await confirmSignature(signature)
        if let err = status.err {
            return .failedOnChain(message: err, status: status)
        }
        return .landed(status)
    }

    func confirmSignatureWithExpiry(
        _ signature: String,
        lastValidBlockHeight: UInt64
    ) async throws -> SignatureCheckOutcome {
        try await checkSignatureStatus(signature, lastValidBlockHeight: lastValidBlockHeight)
    }

    func fetchSettlement(multisig: String, index: String) async throws -> Settlement? {
        nil
    }
}

/// Real signing-path backend built on ChainCore's two-endpoint `SolanaRpcClient`, `ApproverFlow`,
/// `StoredMessages`, `ConfigDecoder`, `VoteTransactionBuilder` and `ExecuteTransactionBuilder`.
public final class ChainCoreSignBackend: SignChainBackend, @unchecked Sendable {
    public let rpc: SolanaRpcClient
    public let commitment: Commitment
    public let programId: String
    public let decodeContext: DecodeContext
    public let configContext: ConfigContext
    public let nowProvider: @Sendable () -> Int64
    public let settlementProvider: (@Sendable (String, String) async throws -> Settlement?)?
    public let pollIntervalNanoseconds: UInt64
    public let confirmTimeoutMs: Int64
    private let core: EmbeddedCore?
    private let heightTrackingLock = NSLock()
    private var previousHeightsBySignature: [String: (EndpointHeightReading, EndpointHeightReading)] = [:]
    private static let maxTrackedSignatures = 64

    public init(
        rpc: SolanaRpcClient,
        commitment: Commitment = .confirmed,
        programId: String = SquadsPda.programId,
        decodeContext: DecodeContext = DecodeContext(),
        configContext: ConfigContext = ConfigContext(),
        core: EmbeddedCore? = nil,
        pollIntervalNanoseconds: UInt64 = 500_000_000,
        confirmTimeoutMs: Int64 = 90_000,
        nowProvider: @escaping @Sendable () -> Int64 = { KitTime.unixMs(Date()) },
        settlementProvider: (@Sendable (String, String) async throws -> Settlement?)? = nil
    ) {
        self.rpc = rpc
        self.commitment = commitment
        self.programId = programId
        self.decodeContext = decodeContext
        self.configContext = configContext
        self.core = core
        self.pollIntervalNanoseconds = pollIntervalNanoseconds
        self.confirmTimeoutMs = confirmTimeoutMs
        self.nowProvider = nowProvider
        self.settlementProvider = settlementProvider
    }

    public func readProposal(multisig: String, index: String) async throws -> SignReadOutcome {
        let propPda = try SquadsPda.proposal(multisig: multisig, index: index, programId: programId, core: core)
        let txPda = try SquadsPda.transaction(multisig: multisig, index: index, programId: programId, core: core)

        let verified: VerifiedReadResult
        do {
            verified = try await rpc.readVerified(
                [multisig, propPda.address, txPda.address],
                commitment: commitment
            )
        } catch let mismatch as VerificationMismatchError {
            return .endpointMismatch(endpoints: mismatch.read.endpoints)
        }
        guard verified.read.match else {
            return .endpointMismatch(endpoints: verified.read.endpoints)
        }
        guard let msInfo = verified.accounts[0],
              let propInfo = verified.accounts[1],
              let txInfo = verified.accounts[2]
        else {
            throw SignPrepareError.failed("The proposal was not found on both endpoints.")
        }

        let decodedMultisig = try SquadsAccounts.decodeVerifiedMultisig(msInfo, programId: programId, core: core)
        let decodedProposal = try SquadsAccounts.decodeVerifiedProposal(
            propInfo,
            multisig: multisig,
            index: index,
            programId: programId,
            core: core
        )

        let clockResult: VerifiedReadResult
        do {
            clockResult = try await rpc.readVerified([ApproverFlow.clockSysvarAddress], commitment: commitment)
        } catch let mismatch as VerificationMismatchError {
            return .endpointMismatch(endpoints: mismatch.read.endpoints)
        }
        guard clockResult.read.match,
              let clockAccount = clockResult.accounts[0],
              clockAccount.owner == ApproverFlow.sysvarProgramId,
              !clockAccount.executable
        else {
            return .endpointMismatch(endpoints: clockResult.read.endpoints)
        }
        let clockBytes = [UInt8](try clockAccount.decodedData())
        guard clockBytes.count == 40 else {
            throw RpcError.protocolViolation("Invalid verified Clock sysvar length")
        }
        let chainUnixSec = Self.readI64LE(clockBytes, offset: 32)
        let chainNowMs = chainUnixSec * 1000

        let rawTxData = try txInfo.decodedData()
        let storedAccount = try SquadsAccounts.decode(txInfo, programId: programId, core: core)
        let slot = verified.read.accounts.map(\.slot).max() ?? 0
        let (status, statusAtSec) = Self.mapStatus(decodedProposal.status)
        let isFinished = status == .executed || status == .rejected || status == .cancelled
        let stale = !isFinished && Self.isStale(index: index, staleTransactionIndex: decodedMultisig.staleTransactionIndex)
        let statusAtMs = statusAtSec * 1000
        let executableAtMs: Int64? = status == .approved ? (statusAtMs + Int64(decodedMultisig.timeLock) * 1000) : nil
        let voters = decodedMultisig.members.filter(\.permissions.canVote).map(\.key)
        let executors = decodedMultisig.members.filter(\.permissions.canExecute).map(\.key)
        let rejectCutoff = max(1, voters.count - Int(decodedMultisig.threshold) + 1)
        let payloadHashHex = ByteCodec.sha256Hex(rawTxData)

        switch storedAccount {
        case .vaultTransaction:
            let decodedVt = try SquadsAccounts.decodeVerifiedVaultTransaction(
                txInfo,
                multisig: multisig,
                index: index,
                programId: programId,
                core: core
            )
            var lookupTables: [LookupTableAccount] = []
            var lookupRead: RpcVerifiedRead? = nil
            let lutKeys = decodedVt.message.addressTableLookups.map(\.accountKey)
            if !lutKeys.isEmpty {
                var seen = Set<String>()
                let uniqueLuts = lutKeys.filter { seen.insert($0).inserted }
                let lutVerified: VerifiedReadResult
                do {
                    lutVerified = try await rpc.readVerified(uniqueLuts, commitment: commitment)
                } catch let mismatch as VerificationMismatchError {
                    return .endpointMismatch(endpoints: mismatch.read.endpoints)
                }
                guard lutVerified.read.match else {
                    return .endpointMismatch(endpoints: lutVerified.read.endpoints)
                }
                lookupRead = lutVerified.read
                for (i, account) in lutVerified.accounts.enumerated() {
                    guard let account else {
                        throw RpcError.protocolViolation("Referenced lookup table missing: \(uniqueLuts[i])")
                    }
                    lookupTables.append(try LookupTables.decode(account))
                }
            }

            let resolved = try StoredMessageCodec.decompile(decodedVt.message, lookupTables: lookupTables, core: core)
            let decodeResult = try StoredMessages.decode(
                decodedVt.message,
                lookupTables: lookupTables,
                context: decodeContext,
                registry: createDecoderRegistry(core: core)
            )
            let vaultPda = try SquadsPda.vault(multisig: multisig, index: decodedVt.vaultIndex, programId: programId, core: core)
            let state = VerifiedProposalState(
                multisigAddress: multisig,
                transactionIndex: index,
                transactionPda: txPda.address,
                proposalPda: propPda.address,
                multisig: decodedMultisig,
                proposal: decodedProposal,
                vaultTransaction: decodedVt,
                vaultTransactionData: rawTxData,
                lookupTables: lookupTables,
                resolvedInstructions: resolved,
                accountRead: verified.read,
                lookupTableRead: lookupRead
            )
            return .verified(
                VerifiedSigningRead(
                    endpoints: verified.read.endpoints,
                    slot: slot,
                    multisig: multisig,
                    index: index,
                    txKind: .vault,
                    status: status,
                    stale: stale,
                    statusAtMs: statusAtMs,
                    executableAtMs: executableAtMs,
                    threshold: Int(decodedMultisig.threshold),
                    timeLockSec: Int64(decodedMultisig.timeLock),
                    rejectCutoff: rejectCutoff,
                    voters: voters,
                    executors: executors,
                    approved: decodedProposal.approved,
                    rejected: decodedProposal.rejected,
                    cancelled: decodedProposal.cancelled,
                    vaultIndex: Int(decodedVt.vaultIndex),
                    vaultAddress: vaultPda.address,
                    actions: decodeResult.actions,
                    flags: decodeResult.flags,
                    payloadHashHex: payloadHashHex,
                    chainNowMs: chainNowMs,
                    readAtMs: nowProvider(),
                    verifiedState: state
                )
            )

        case .configTransaction(let configTx):
            guard configTx.multisig == multisig,
                  configTx.index == index,
                  configTx.bump == txPda.bump
            else {
                throw AccountDecodeError.identityMismatch("ConfigTransaction PDA or identity mismatch for \(multisig)#\(index)")
            }

            var seenLimitAddrs = Set<String>()
            var referencedLimitAddrs: [String] = []
            for action in configTx.actions {
                if case .removeSpendingLimit(let addr) = action, seenLimitAddrs.insert(addr).inserted {
                    referencedLimitAddrs.append(addr)
                }
            }

            var verifiedLimitViews: [SpendingLimitView] = []
            var verifiedLimitAddrs = Set<String>()
            var confirmedAbsentLimitAddrs = Set<String>()

            if !referencedLimitAddrs.isEmpty {
                let limitRead: VerifiedReadResult?
                do {
                    limitRead = try await rpc.readVerified(referencedLimitAddrs, commitment: commitment)
                } catch let mismatch as VerificationMismatchError {
                    return .endpointMismatch(endpoints: mismatch.read.endpoints)
                } catch {
                    // Baseline could not be read from both endpoints; leave unverified so
                    // SignRules.reconcileConfigActions marks each affected action "effect unknown".
                    limitRead = nil
                }

                if let limitRead {
                    guard limitRead.read.match else {
                        return .endpointMismatch(endpoints: limitRead.read.endpoints)
                    }
                    for (i, addr) in referencedLimitAddrs.enumerated() {
                        guard i < limitRead.accounts.count else { continue }
                        guard let account = limitRead.accounts[i] else {
                            confirmedAbsentLimitAddrs.insert(addr)
                            continue
                        }
                        if account.owner != programId || account.executable {
                            confirmedAbsentLimitAddrs.insert(addr)
                            continue
                        }
                        do {
                            guard case .spendingLimit(let sl) = try SquadsAccounts.decode(
                                account,
                                expectedType: .spendingLimit,
                                programId: programId,
                                core: core
                            ) else {
                                continue
                            }
                            if sl.multisig != multisig {
                                confirmedAbsentLimitAddrs.insert(addr)
                                continue
                            }
                            let derived = try SquadsPda.spendingLimit(
                                multisig: multisig,
                                createKey: sl.createKey,
                                programId: programId,
                                core: core
                            )
                            guard derived.address == addr, derived.bump == sl.bump else {
                                continue
                            }
                            if let view = try Self.makeSpendingLimitView(address: addr, account: sl) {
                                verifiedLimitViews.append(view)
                                verifiedLimitAddrs.insert(addr)
                            }
                        } catch {
                            // Unreadable/malformed Squads account -> keep out of verified & absent sets
                            // so it renders as "effect unknown".
                        }
                    }
                }
            }

            let snapshot = try Self.makeSnapshot(
                multisigAddress: multisig,
                account: decodedMultisig,
                spendingLimits: verifiedLimitViews,
                slot: slot
            )
            let decodedConfig = try ConfigDecoder.decodeConfigTransaction(
                accountAddress: try Address(txPda.address),
                account: configTx,
                snapshot: snapshot,
                context: configContext,
                programId: programId,
                core: core
            )
            let reconciledActions = SignRules.reconcileConfigActions(
                configActions: decodedConfig.configActions,
                decodedActions: decodedConfig.actions,
                verifiedSpendingLimits: verifiedLimitAddrs,
                confirmedAbsentSpendingLimits: confirmedAbsentLimitAddrs,
                spendingLimitsEnumerated: false
            )
            return .verified(
                VerifiedSigningRead(
                    endpoints: verified.read.endpoints,
                    slot: slot,
                    multisig: multisig,
                    index: index,
                    txKind: .config,
                    status: status,
                    stale: stale,
                    statusAtMs: statusAtMs,
                    executableAtMs: executableAtMs,
                    threshold: Int(decodedMultisig.threshold),
                    timeLockSec: Int64(decodedMultisig.timeLock),
                    rejectCutoff: rejectCutoff,
                    voters: voters,
                    executors: executors,
                    approved: decodedProposal.approved,
                    rejected: decodedProposal.rejected,
                    cancelled: decodedProposal.cancelled,
                    vaultIndex: nil,
                    vaultAddress: nil,
                    actions: reconciledActions,
                    flags: decodedConfig.flags,
                    payloadHashHex: payloadHashHex,
                    chainNowMs: chainNowMs,
                    readAtMs: nowProvider(),
                    verifiedState: nil
                )
            )

        default:
            throw SignPrepareError.refused("Unsupported transaction account kind.")
        }
    }

    public func prepareTransaction(
        action: SignSheetAction,
        read: VerifiedSigningRead,
        member: String
    ) async throws -> (transaction: UnsignedTransaction, executeChecked: Bool) {
        let prepared = try await prepareTransactionWithExpiry(action: action, read: read, member: member)
        return (prepared.transaction, prepared.executeChecked)
    }

    /// Confirms the recent blockhash and its `lastValidBlockHeight` across both independent RPC
    /// endpoints before constructing the transaction (AND-07).
    public func prepareTransactionWithExpiry(
        action: SignSheetAction,
        read: VerifiedSigningRead,
        member: String
    ) async throws -> PreparedSigningTransaction {
        let verifiedBlock: VerifiedBlockhash
        do {
            verifiedBlock = try await rpc.readVerifiedLatestBlockhash(commitment: commitment)
        } catch let rpcErr as RpcError {
            throw SignPrepareError.failed(rpcErr.localizedDescription)
        }
        let blockhash = verifiedBlock.blockhash
        do {
            switch action {
            case .approve, .approveAndExecute:
                let tx = try VoteTransactionBuilder.build(
                    multisig: read.multisig,
                    transactionIndex: read.index,
                    member: member,
                    vote: .approve,
                    blockhash: blockhash,
                    programId: programId,
                    core: core
                )
                return PreparedSigningTransaction(
                    transaction: tx,
                    executeChecked: false,
                    lastValidBlockHeight: verifiedBlock.lastValidBlockHeight
                )

            case .reject:
                let tx = try VoteTransactionBuilder.build(
                    multisig: read.multisig,
                    transactionIndex: read.index,
                    member: member,
                    vote: .reject,
                    blockhash: blockhash,
                    programId: programId,
                    core: core
                )
                return PreparedSigningTransaction(
                    transaction: tx,
                    executeChecked: false,
                    lastValidBlockHeight: verifiedBlock.lastValidBlockHeight
                )

            case .cancel:
                let tx = try VoteTransactionBuilder.build(
                    multisig: read.multisig,
                    transactionIndex: read.index,
                    member: member,
                    vote: .cancel,
                    blockhash: blockhash,
                    programId: programId,
                    core: core
                )
                return PreparedSigningTransaction(
                    transaction: tx,
                    executeChecked: false,
                    lastValidBlockHeight: verifiedBlock.lastValidBlockHeight
                )

            case .execute:
                guard let state = read.verifiedState else {
                    throw SignPrepareError.refused("Config execute is not supported by the local vault execute builder.")
                }
                let (tx, _) = try await ApproverFlow.buildAndSimulateExecute(
                    rpc: rpc,
                    state: state,
                    member: member,
                    blockhash: blockhash,
                    commitment: commitment,
                    programId: programId,
                    core: core
                )
                return PreparedSigningTransaction(
                    transaction: tx,
                    executeChecked: true,
                    lastValidBlockHeight: verifiedBlock.lastValidBlockHeight
                )
            }
        } catch let mismatch as VerificationMismatchError {
            throw SignPrepareError.endpointMismatch(endpoints: mismatch.read.endpoints)
        } catch let txErr as TransactionBuildError {
            switch txErr {
            case .timeLockNotReleased(let releaseTimestamp):
                throw SignPrepareError.timeLockNotReleased(releaseAtChainMs: releaseTimestamp * 1000)
            case .simulationFailed(let err):
                throw SignPrepareError.executeCheckFailed(err)
            case .unsafeInnerTransaction(let detail), .unsafePrelude(let detail):
                throw SignPrepareError.refused(detail)
            case .proposalNotExecutable(let detail):
                throw SignPrepareError.refused(detail)
            case .invalidArgument(let detail), .buildFailed(let detail):
                throw SignPrepareError.failed(detail)
            }
        }
    }

    public func sendSignedTransaction(_ signedB64: String) async throws -> String {
        try await rpc.send(txB64: signedB64, options: SendOptions(maxRetries: 0))
    }

    /// Reads signature status from both independent RPC endpoints and declares expiry ONLY when
    /// both endpoints return plausible, agreeing block heights strictly above `lastValidBlockHeight`
    /// followed by a post-height signature re-check on both endpoints (AND-07, AND-09).
    public func checkSignatureStatus(
        _ signature: String,
        lastValidBlockHeight: UInt64
    ) async throws -> SignatureCheckOutcome {
        do {
            let pair = try await rpc.readVerifiedSignatureStatus(signature)
            switch Self.evaluateStatusPair(pair) {
            case .decided(let outcome):
                clearTrackedHeights(for: signature)
                return outcome
            case .undecided:
                return .unknown(reason: BlockhashExpiry.unknownReason)
            case .bothMissing, .singleFinalized:
                let previous = trackedHeights(for: signature)
                let (expiry, agreedReadings) = try await rpc.checkBlockhashExpiry(
                    lastValidBlockHeight: lastValidBlockHeight,
                    commitment: commitment,
                    previousFirst: previous?.0,
                    previousSecond: previous?.1
                )
                if let agreedReadings {
                    saveTrackedHeights(agreedReadings, for: signature)
                }
                guard case .expired(_, let primaryHeight, let secondaryHeight, _, _, _) = expiry else {
                    return .unknown(reason: BlockhashExpiry.unknownReason)
                }
                // Re-read signature status on both independent endpoints after verifying block
                // height past expiry so a transaction that landed right before expiry is never
                // falsely declared expired.
                let recheckPair = try await rpc.readVerifiedSignatureStatus(signature)
                switch Self.evaluateStatusPair(recheckPair) {
                case .decided(let outcome):
                    clearTrackedHeights(for: signature)
                    return outcome
                case .bothMissing:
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
                    return .unknown(reason: BlockhashExpiry.unknownReason)
                }
            }
        } catch let cancelled as CancellationError {
            throw cancelled
        } catch {
            return .unknown(reason: BlockhashExpiry.unknownReason)
        }
    }

    /// Dual-endpoint signature check without block-height expiry (used to reconcile unreadable
    /// pending submission records that may be missing a trustworthy `lastValidBlockHeight`, AND-12).
    public func checkSignatureStatusWithoutExpiry(_ signature: String) async throws -> SignatureCheckOutcome {
        do {
            let pair = try await rpc.readVerifiedSignatureStatus(signature)
            if case .decided(let outcome) = Self.evaluateStatusPair(pair) {
                return outcome
            }
            return .unknown(reason: BlockhashExpiry.unknownReason)
        } catch let cancelled as CancellationError {
            throw cancelled
        } catch {
            return .unknown(reason: BlockhashExpiry.unknownReason)
        }
    }

    public func confirmSignatureWithExpiry(
        _ signature: String,
        lastValidBlockHeight: UInt64
    ) async throws -> SignatureCheckOutcome {
        let deadline = nowProvider() + confirmTimeoutMs
        while true {
            let checked = try await checkSignatureStatus(signature, lastValidBlockHeight: lastValidBlockHeight)
            switch checked {
            case .landed, .failedOnChain, .expired, .staleAsymmetric:
                return checked
            case .unknown:
                if nowProvider() >= deadline {
                    return .unknown(reason: BlockhashExpiry.unknownReason)
                }
                try await Task.sleep(nanoseconds: pollIntervalNanoseconds)
            }
        }
    }

    public func confirmSignature(_ signature: String) async throws -> RpcSignatureStatus {
        let checked = try await confirmSignatureWithExpiry(
            signature,
            lastValidBlockHeight: BlockhashExpiry.maxSafeInteger
        )
        switch checked {
        case .landed(let status):
            return status
        case .failedOnChain(_, let status):
            return status
        case .expired:
            throw SignPrepareError.failed(SignRules.transactionExpiredMessage)
        case .staleAsymmetric, .unknown:
            throw SignPrepareError.failed(BlockhashExpiry.unknownReason)
        }
    }

    private enum StatusPairEvaluation {
        case decided(SignatureCheckOutcome)
        case bothMissing
        case singleFinalized(RpcSignatureStatus)
        case undecided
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

    private func trackedHeights(for signature: String) -> (EndpointHeightReading, EndpointHeightReading)? {
        heightTrackingLock.withLock { previousHeightsBySignature[signature] }
    }

    private func saveTrackedHeights(_ readings: (EndpointHeightReading, EndpointHeightReading), for signature: String) {
        heightTrackingLock.withLock {
            if previousHeightsBySignature.count >= Self.maxTrackedSignatures,
               previousHeightsBySignature[signature] == nil
            {
                previousHeightsBySignature.removeAll()
            }
            previousHeightsBySignature[signature] = readings
        }
    }

    private func clearTrackedHeights(for signature: String) {
        heightTrackingLock.withLock {
            _ = previousHeightsBySignature.removeValue(forKey: signature)
        }
    }

    public func fetchSettlement(multisig: String, index: String) async throws -> Settlement? {
        guard let settlementProvider else { return nil }
        return try await settlementProvider(multisig, index)
    }

    private static func isStale(index: String, staleTransactionIndex: String) -> Bool {
        guard let i = UInt64(index), let stale = UInt64(staleTransactionIndex) else { return false }
        return i <= stale
    }

    private static func mapStatus(_ status: StoredProposalStatus) -> (ProposalStatus, Int64) {
        switch status {
        case .draft(let ts): return (.draft, Int64(ts) ?? 0)
        case .active(let ts): return (.active, Int64(ts) ?? 0)
        case .rejected(let ts): return (.rejected, Int64(ts) ?? 0)
        case .approved(let ts): return (.approved, Int64(ts) ?? 0)
        case .executing: return (.approved, 0)
        case .executed(let ts): return (.executed, Int64(ts) ?? 0)
        case .cancelled(let ts): return (.cancelled, Int64(ts) ?? 0)
        }
    }

    private static let spendingPeriods: [SpendingLimitPeriod] = [.oneTime, .day, .week, .month]

    private static func makeSpendingLimitView(
        address: String,
        account: SpendingLimitAccount
    ) throws -> SpendingLimitView? {
        let periodIdx = Int(account.period)
        guard periodIdx < spendingPeriods.count else { return nil }
        guard ByteCodec.isValidU64(account.amount), ByteCodec.isValidU64(account.remainingAmount) else {
            return nil
        }
        let mintStr = account.mint == DecodePrograms.system ? "SOL" : account.mint
        return SpendingLimitView(
            address: try Address(address),
            vaultIndex: Int64(account.vaultIndex),
            mint: try AssetMint(mintStr),
            amount: try U64(account.amount),
            remaining: try U64(account.remainingAmount),
            period: spendingPeriods[periodIdx],
            members: try account.members.map { try Address($0) },
            destinations: try account.destinations.map { try Address($0) }
        )
    }

    private static func makeSnapshot(
        multisigAddress: String,
        account: MultisigAccount,
        spendingLimits: [SpendingLimitView] = [],
        slot: UInt64
    ) throws -> SquadronSnapshot {
        let configAuth: Address? = account.configAuthority == DecodePrograms.system
            ? nil
            : try Address(account.configAuthority)
        let rentCollector: Address? = try account.rentCollector.map { try Address($0) }
        let members: [Member] = try account.members.map { stored in
            let initiateOnly = stored.permissions.canInitiate && !stored.permissions.canVote && !stored.permissions.canExecute
            return Member(
                key: try Address(stored.key),
                initiate: stored.permissions.canInitiate,
                vote: stored.permissions.canVote,
                execute: stored.permissions.canExecute,
                label: nil,
                kind: initiateOnly ? .agent : .human
            )
        }
        return SquadronSnapshot(
            multisig: try Address(multisigAddress),
            createKey: try Address(account.createKey),
            configAuthority: configAuth,
            threshold: Int64(account.threshold),
            timeLockSec: Int64(account.timeLock),
            transactionIndex: try U64(account.transactionIndex),
            staleTransactionIndex: try U64(account.staleTransactionIndex),
            rentCollector: rentCollector,
            members: members,
            vaults: [],
            spendingLimits: spendingLimits,
            slot: Int64(slot)
        )
    }

    private static func readI64LE(_ bytes: [UInt8], offset: Int) -> Int64 {
        var bits: UInt64 = 0
        for i in 0..<8 {
            bits |= UInt64(bytes[offset + i]) << UInt64(i * 8)
        }
        return Int64(bitPattern: bits)
    }
}

/// Drives S11 through verified read -> local build & execute gate -> hold-to-confirm -> durable
/// pending record -> single sign-only wallet session -> verify -> durable sending record -> send
/// -> dual-endpoint confirm/expiry -> optional keeper settlement polling.
@MainActor
public final class SignSessionController: ObservableObject {
    public static let staleReadWindowMs: Int64 = 20_000

    @Published public private(set) var phase: SignPhase = .checking
    @Published public var acknowledged = false
    @Published public private(set) var settlement: Settlement?

    public let multisig: String
    public let index: String
    public let action: SignSheetAction
    public let projection: ProposalView?
    public let wallet: (any SignWallet)?
    public let backend: any SignChainBackend
    public let pendingSubmissionStore: any PendingSubmissionStoring
    public let sessionGuard: WalletSessionGuard
    public let webHost: String
    public let nowProvider: @Sendable () -> Int64
    public let onCompleted: ((VerifiedSigningRead, String) -> Void)?

    private var preparedLastValidBlockHeight: UInt64 = 0

    public init(
        multisig: String,
        index: String,
        action: SignSheetAction,
        projection: ProposalView? = nil,
        wallet: (any SignWallet)?,
        backend: any SignChainBackend,
        pendingSubmissionStore: any PendingSubmissionStoring = FilePendingSubmissionStore.shared,
        sessionGuard: WalletSessionGuard = WalletSessionGuard(),
        webHost: String? = nil,
        nowProvider: @escaping @Sendable () -> Int64 = { KitTime.unixMs(Date()) },
        onCompleted: ((VerifiedSigningRead, String) -> Void)? = nil
    ) {
        self.multisig = multisig
        self.index = index
        self.action = action
        self.projection = projection
        self.wallet = wallet
        self.backend = backend
        self.pendingSubmissionStore = pendingSubmissionStore
        self.sessionGuard = sessionGuard
        self.webHost = webHost ?? ShellRegistry.webHost
        self.nowProvider = nowProvider
        self.onCompleted = onCompleted
    }

    /// Initializes a controller directly in a fixed phase for previews and snapshot rendering.
    public init(
        previewPhase: SignPhase,
        multisig: String,
        index: String,
        action: SignSheetAction,
        projection: ProposalView? = nil,
        wallet: (any SignWallet)? = nil,
        settlement: Settlement? = nil,
        acknowledged: Bool = false,
        backend: any SignChainBackend,
        pendingSubmissionStore: any PendingSubmissionStoring = InMemoryPendingSubmissionStore(),
        nowProvider: @escaping @Sendable () -> Int64 = { KitTime.unixMs(Date()) }
    ) {
        self.multisig = multisig
        self.index = index
        self.action = action
        self.projection = projection
        self.wallet = wallet
        self.backend = backend
        self.pendingSubmissionStore = pendingSubmissionStore
        self.sessionGuard = WalletSessionGuard()
        self.webHost = ShellRegistry.webHost
        self.nowProvider = nowProvider
        self.onCompleted = nil
        self.phase = previewPhase
        self.settlement = settlement
        self.acknowledged = acknowledged
    }

    private var blocksUnknownInstructions: Bool {
        action == .approve || action == .execute || action == .approveAndExecute
    }

    /// True only when hold-to-confirm may unlock for the current phase and warning state.
    public var canConfirmHold: Bool {
        guard case .ready(let read, _, _, _) = phase, wallet?.identity != nil else { return false }
        if blocksUnknownInstructions && SignRules.hasUnknownInstruction(read.actions, flags: read.flags) {
            return false
        }
        if SignRules.needsAcknowledgement(action: action, read: read, projection: projection) {
            return acknowledged
        }
        return true
    }

    public func load() async {
        acknowledged = false
        phase = .checking
        // AND-08: disconnected sessions never reconcile another member's pending record.
        guard let identity = wallet?.identity else {
            phase = .blocked(read: nil, reason: .closed("Connect a wallet to vote"))
            return
        }

        // Check durable pending submission state scoped by (multisig, index, action, signer)
        // before preparing a new wallet session (AND-08, AND-12, AND-13).
        if let conflict = pendingSubmissionStore.findConflict(
            multisig: multisig,
            index: index,
            action: action,
            signer: identity.publicKey
        ) {
            let handled = await handlePendingConflict(conflict, identity: identity, existingRead: nil)
            if handled { return }
        }

        await loadFreshProposal(identity: identity)
    }

    public func confirmHold() async {
        guard case .ready(var activeRead, var prepared, var executeChecked, _) = phase,
              let wallet,
              let identity = wallet.identity
        else {
            return
        }

        if blocksUnknownInstructions && SignRules.hasUnknownInstruction(activeRead.actions, flags: activeRead.flags) {
            acknowledged = false
            phase = .blocked(read: activeRead, reason: .unknownInstruction)
            return
        }

        if SignRules.needsAcknowledgement(action: action, read: activeRead, projection: projection), !acknowledged {
            return
        }

        // Re-check durable pending submissions before opening the wallet (AND-08, AND-12, AND-13).
        if let conflict = pendingSubmissionStore.findConflict(
            multisig: multisig,
            index: index,
            action: action,
            signer: identity.publicKey
        ) {
            let handled = await handlePendingConflict(conflict, identity: identity, existingRead: activeRead)
            if handled { return }
        }

        // Refresh stale reads (>20 s old) before opening the wallet; if anything decoded changed,
        // stop and require the signer to read and hold again.
        if nowProvider() - activeRead.readAtMs > Self.staleReadWindowMs {
            do {
                let outcome = try await backend.readProposal(multisig: multisig, index: index)
                switch outcome {
                case .endpointMismatch(let endpoints):
                    acknowledged = false
                    phase = .blocked(read: nil, reason: .endpoints(endpoints: endpoints))
                    return
                case .verified(let freshRead):
                    if let block = SignRules.blockFor(action: action, read: freshRead, memberKey: identity.publicKey, nowMs: nowProvider()) {
                        acknowledged = false
                        phase = .blocked(read: freshRead, reason: block)
                        return
                    }
                    if !SignRules.sameShown(activeRead, freshRead) {
                        acknowledged = false
                        try await prepareForReady(read: freshRead, identity: identity, changed: true)
                        return
                    }
                    let rebuilt = try await backend.prepareTransactionWithExpiry(
                        action: action,
                        read: freshRead,
                        member: identity.publicKey
                    )
                    activeRead = freshRead
                    prepared = rebuilt.transaction
                    executeChecked = rebuilt.executeChecked
                    preparedLastValidBlockHeight = rebuilt.lastValidBlockHeight
                    if let tooLargeBlock = checkPayloadLimit(wallet: wallet, identity: identity, transaction: prepared) {
                        phase = .blocked(read: activeRead, reason: tooLargeBlock)
                        return
                    }
                }
            } catch let prepErr as SignPrepareError {
                applyPrepareError(prepErr, read: activeRead)
                return
            } catch {
                phase = .error(read: activeRead, message: error.localizedDescription)
                return
            }
        }

        // Check payload size again before persisting or opening the wallet.
        if let tooLargeBlock = checkPayloadLimit(wallet: wallet, identity: identity, transaction: prepared) {
            phase = .blocked(read: activeRead, reason: tooLargeBlock)
            return
        }

        // AND-12: verify durable storage is readable and writable BEFORE opening the wallet.
        do {
            try pendingSubmissionStore.verifyWritable()
        } catch {
            phase = .failed(
                read: activeRead,
                word: "Not sent",
                message: error.localizedDescription,
                signature: nil,
                unsettled: false,
                pendingSigner: nil
            )
            return
        }

        // Persist durable pending-submission record BEFORE opening the wallet (scoped by squadron & member).
        let awaitingRecord = PendingSubmissionRecord(
            multisig: multisig,
            index: index,
            action: action,
            signer: identity.publicKey,
            stage: .awaitingWallet,
            signature: nil,
            lastValidBlockHeight: preparedLastValidBlockHeight,
            recordedAtMs: nowProvider()
        )
        do {
            try pendingSubmissionStore.save(awaitingRecord)
        } catch {
            phase = .failed(
                read: activeRead,
                word: "Not sent",
                message: error.localizedDescription,
                signature: nil,
                unsettled: false,
                pendingSigner: nil
            )
            return
        }

        phase = .wallet(read: activeRead, walletName: identity.walletName)

        let walletResult: SignWalletResult
        do {
            walletResult = try await sessionGuard.runSingleTransaction {
                try await wallet.signTransaction(prepared)
            }
        } catch let walletErr as SignWalletError {
            // Sign-only wallet never broadcasts; clear awaiting-wallet record on decline/pre-sign error.
            pendingSubmissionStore.clear(multisig: multisig, index: index, action: action, signer: identity.publicKey)
            switch walletErr {
            case .declined:
                phase = .failed(
                    read: activeRead,
                    word: "Not sent",
                    message: "The wallet closed before signing.",
                    signature: nil,
                    unsettled: false,
                    pendingSigner: nil
                )
            case .payloadTooLarge(let byteLength, let limit):
                phase = .blocked(
                    read: activeRead,
                    reason: .tooLarge(
                        walletName: identity.walletName,
                        byteLength: byteLength,
                        limit: limit,
                        webURL: SignRules.webProposalURL(host: webHost, multisig: multisig, index: index)
                    )
                )
            default:
                phase = .failed(
                    read: activeRead,
                    word: "Not sent",
                    message: walletErr.localizedDescription,
                    signature: nil,
                    unsettled: false,
                    pendingSigner: nil
                )
            }
            return
        } catch {
            pendingSubmissionStore.clear(multisig: multisig, index: index, action: action, signer: identity.publicKey)
            phase = .failed(
                read: activeRead,
                word: "Not sent",
                message: error.localizedDescription,
                signature: nil,
                unsettled: false,
                pendingSigner: nil
            )
            return
        }

        let verifiedSig: String
        do {
            verifiedSig = try SignedTransactionVerifier.verify(
                unsigned: prepared,
                returned: walletResult,
                expectedMemberKey: identity.publicKey
            )
        } catch {
            pendingSubmissionStore.clear(multisig: multisig, index: index, action: action, signer: identity.publicKey)
            phase = .failed(
                read: activeRead,
                word: "Not sent",
                message: error.localizedDescription,
                signature: nil,
                unsettled: false,
                pendingSigner: nil
            )
            return
        }

        await persistAndBroadcastSigned(
            signedTransactionB64: walletResult.signedTransactionB64,
            verifiedSignature: verifiedSig,
            lastValidBlockHeight: preparedLastValidBlockHeight,
            activeRead: activeRead,
            memberKey: identity.publicKey
        )
        _ = executeChecked
    }

    public func refreshSettlement() async {
        if let latest = try? await backend.fetchSettlement(multisig: multisig, index: index) {
            settlement = latest
        }
    }

    public func retry() async {
        // Never interrupt an active own broadcast in `.sending` (AND-06).
        if case .sending(_, _, let pendingSigner) = phase, pendingSigner == nil {
            return
        }
        // Cancel an in-flight wallet prompt cleanly when returning from `.wallet`.
        if case .wallet = phase {
            wallet?.cancelPendingSign()
            if let key = wallet?.identity?.publicKey,
               let existing = pendingSubmissionStore.load(multisig: multisig, index: index, action: action, signer: key),
               existing.stage == .awaitingWallet
            {
                pendingSubmissionStore.clear(multisig: multisig, index: index, action: action, signer: key)
            }
            await load()
            return
        }
        // AND-12: Re-check an unreadable pending submission strictly via two-endpoint signature status
        // (never block-height expiry); clear ONLY the exact settled verbatim entry.
        if case .blocked(let read, .pendingSubmissionUnreadable(let detail, let sig, let pendingSigner, let rawEntry, let wholeCorrupt)) = phase {
            if !wholeCorrupt, let sig, let rawEntry {
                let checked = (try? await backend.checkSignatureStatusWithoutExpiry(sig))
                    ?? .unknown(reason: BlockhashExpiry.unknownReason)
                switch checked {
                case .landed, .failedOnChain:
                    pendingSubmissionStore.clearUnreadableEntry(rawEntry: rawEntry)
                    await load()
                case .expired, .staleAsymmetric, .unknown:
                    phase = .blocked(
                        read: read,
                        reason: .pendingSubmissionUnreadable(
                            detail: detail,
                            signature: sig,
                            pendingSigner: pendingSigner,
                            rawEntry: rawEntry,
                            wholeStoreCorrupt: wholeCorrupt
                        )
                    )
                }
                return
            }
            await load()
            return
        }
        await load()
    }

    // MARK: - Broadcast & Dual-Endpoint Reconciliation

    private func persistAndBroadcastSigned(
        signedTransactionB64: String,
        verifiedSignature: String,
        lastValidBlockHeight: UInt64,
        activeRead: VerifiedSigningRead,
        memberKey: String
    ) async {
        // Persist durable `.sending` record BEFORE calling `sendSignedTransaction` (AND-06, AND-12).
        let sendingRecord = PendingSubmissionRecord(
            multisig: multisig,
            index: index,
            action: action,
            signer: memberKey,
            stage: .sending,
            signature: verifiedSignature,
            lastValidBlockHeight: lastValidBlockHeight,
            recordedAtMs: nowProvider()
        )
        do {
            try pendingSubmissionStore.save(sendingRecord)
        } catch {
            // Disk flush failed before broadcast: abort with zero RPC send calls.
            pendingSubmissionStore.clear(multisig: multisig, index: index, action: action, signer: memberKey)
            phase = .failed(
                read: activeRead,
                word: "Not sent",
                message: error.localizedDescription,
                signature: nil,
                unsettled: false,
                pendingSigner: nil
            )
            return
        }

        // Synchronously enter `.sending` BEFORE network broadcast starts so Back/retry cannot cancel.
        phase = .sending(read: activeRead, signature: verifiedSignature, pendingSigner: nil)

        do {
            let sentSig = try await backend.sendSignedTransaction(signedTransactionB64)
            guard sentSig == verifiedSignature else {
                // Unexpected node reply after post: keep pending record and reconcile across both endpoints.
                let outcome = (try? await backend.checkSignatureStatus(
                    verifiedSignature,
                    lastValidBlockHeight: lastValidBlockHeight
                )) ?? .unknown(reason: BlockhashExpiry.unknownReason)
                await applySettlementOutcome(
                    outcome,
                    record: sendingRecord,
                    connectedSigner: memberKey,
                    read: activeRead
                )
                return
            }
        } catch let rpcErr as RpcError {
            if case .rpcResponse = rpcErr {
                // Explicit JSON-RPC preflight refusal: confirm neither endpoint saw it before reporting "Not sent".
                let check = (try? await backend.checkSignatureStatusWithoutExpiry(verifiedSignature))
                    ?? .unknown(reason: BlockhashExpiry.unknownReason)
                switch check {
                case .landed, .failedOnChain:
                    await applySettlementOutcome(check, record: sendingRecord, connectedSigner: memberKey, read: activeRead)
                default:
                    pendingSubmissionStore.clear(multisig: multisig, index: index, action: action, signer: memberKey)
                    phase = .failed(
                        read: activeRead,
                        word: "Not sent",
                        message: rpcErr.localizedDescription,
                        signature: nil,
                        unsettled: false,
                        pendingSigner: nil
                    )
                }
                return
            }
            // Transport or protocol failure during broadcast may have occurred after delivery:
            // never report "Not sent"; reconcile against both endpoints.
            let check = (try? await backend.checkSignatureStatus(
                verifiedSignature,
                lastValidBlockHeight: lastValidBlockHeight
            )) ?? .unknown(reason: BlockhashExpiry.unknownReason)
            await applySettlementOutcome(check, record: sendingRecord, connectedSigner: memberKey, read: activeRead)
            return
        } catch {
            let check = (try? await backend.checkSignatureStatus(
                verifiedSignature,
                lastValidBlockHeight: lastValidBlockHeight
            )) ?? .unknown(reason: BlockhashExpiry.unknownReason)
            await applySettlementOutcome(check, record: sendingRecord, connectedSigner: memberKey, read: activeRead)
            return
        }

        let confirmOutcome: SignatureCheckOutcome
        do {
            confirmOutcome = try await backend.confirmSignatureWithExpiry(
                verifiedSignature,
                lastValidBlockHeight: lastValidBlockHeight
            )
        } catch {
            confirmOutcome = .unknown(reason: BlockhashExpiry.unknownReason)
        }
        await applySettlementOutcome(
            confirmOutcome,
            record: sendingRecord,
            connectedSigner: memberKey,
            read: activeRead
        )
    }

    /// Handles an existing pending conflict found on `load()` or `confirmHold()`.
    /// Returns `true` if the conflict took ownership of the phase (blocking, reconciling, or completing),
    /// or `false` if a stale sign-only `.awaitingWallet` entry was safely cleared to continue normally.
    private func handlePendingConflict(
        _ conflict: PendingConflict,
        identity: SignWalletIdentity,
        existingRead: VerifiedSigningRead?
    ) async -> Bool {
        switch conflict {
        case .unreadable(let bad):
            let contextRead: VerifiedSigningRead?
            if let existingRead {
                contextRead = existingRead
            } else if let outcome = try? await backend.readProposal(multisig: multisig, index: index) {
                switch outcome {
                case .endpointMismatch(let endpoints):
                    phase = .blocked(read: nil, reason: .endpoints(endpoints: endpoints))
                    return true
                case .verified(let r):
                    contextRead = r
                }
            } else {
                contextRead = nil
            }
            phase = .blocked(
                read: contextRead,
                reason: .pendingSubmissionUnreadable(
                    detail: SignRules.unreadablePendingDetail(bad, connectedSigner: identity.publicKey),
                    signature: bad.signature,
                    pendingSigner: bad.pendingSigner,
                    rawEntry: bad.rawEntry,
                    wholeStoreCorrupt: bad.wholeStoreCorrupt
                )
            )
            return true

        case .valid(let record):
            let isOtherMember = record.signer != identity.publicKey
            switch record.stage {
            case .awaitingWallet:
                if isOtherMember {
                    let contextRead = await bestEffortRead(existing: existingRead)
                    phase = .failed(
                        read: contextRead,
                        word: SignRules.otherMemberExecutionHeadline,
                        message: SignRules.otherMemberExecutionUnknownMessage(record.signer),
                        signature: nil,
                        unsettled: true,
                        pendingSigner: record.signer
                    )
                    return true
                }
                // Check for a cold-start wallet redirect completion on `DeeplinkWalletManager`.
                if let manager = wallet as? DeeplinkWalletManager,
                   let completion = manager.consumeColdStartCompletion()
                {
                    switch completion {
                    case .signed(_, _, let memberKey, let signedB64, let sig, _) where memberKey == identity.publicKey:
                        let readForSend = await bestEffortRead(existing: existingRead)
                        if let readForSend {
                            await persistAndBroadcastSigned(
                                signedTransactionB64: signedB64,
                                verifiedSignature: sig,
                                lastValidBlockHeight: record.lastValidBlockHeight,
                                activeRead: readForSend,
                                memberKey: identity.publicKey
                            )
                            return true
                        }
                    case .failed(_, _, .sign, let msg, let wasDeclined, _, _):
                        pendingSubmissionStore.clear(
                            multisig: record.multisig,
                            index: record.index,
                            action: record.action,
                            signer: record.signer
                        )
                        let contextRead = await bestEffortRead(existing: existingRead)
                        phase = .failed(
                            read: contextRead,
                            word: "Not sent",
                            message: wasDeclined ? "The wallet closed before signing." : msg,
                            signature: nil,
                            unsettled: false,
                            pendingSigner: nil
                        )
                        return true
                    default:
                        break
                    }
                }
                // If an active non-expired sign deeplink is still awaiting return from the wallet,
                // remain in `.wallet` rather than opening a duplicate wallet session.
                if let manager = wallet as? DeeplinkWalletManager,
                   let outstanding = manager.outstandingRequest,
                   outstanding.action == .sign,
                   outstanding.expectedMemberKey == identity.publicKey,
                   nowProvider() <= outstanding.expiresAtMs,
                   let contextRead = await bestEffortRead(existing: existingRead)
                {
                    phase = .wallet(read: contextRead, walletName: identity.walletName)
                    return true
                }
                // No signed bytes returned and no live request pending: sign-only wallet never
                // broadcasts on its own, so clear the awaiting-wallet entry and load fresh state.
                pendingSubmissionStore.clear(
                    multisig: record.multisig,
                    index: record.index,
                    action: record.action,
                    signer: record.signer
                )
                return false

            case .sending:
                guard let sig = record.signature else {
                    // Should not happen (codec marks missing sig on .sending unreadable), fail closed.
                    phase = .blocked(
                        read: existingRead,
                        reason: .pendingSubmissionUnreadable(
                            detail: "A pending submission record is missing its transaction signature.",
                            signature: nil,
                            pendingSigner: record.signer,
                            rawEntry: nil,
                            wholeStoreCorrupt: false
                        )
                    )
                    return true
                }
                let contextRead = await bestEffortRead(existing: existingRead)
                phase = .sending(
                    read: contextRead,
                    signature: sig,
                    pendingSigner: isOtherMember ? record.signer : nil
                )
                let outcome = (try? await backend.checkSignatureStatus(
                    sig,
                    lastValidBlockHeight: record.lastValidBlockHeight
                )) ?? .unknown(reason: BlockhashExpiry.unknownReason)
                await applySettlementOutcome(
                    outcome,
                    record: record,
                    connectedSigner: identity.publicKey,
                    read: contextRead
                )
                return true
            }
        }
    }

    private func applySettlementOutcome(
        _ outcome: SignatureCheckOutcome,
        record: PendingSubmissionRecord,
        connectedSigner: String,
        read: VerifiedSigningRead?
    ) async {
        let isOtherMember = record.signer != connectedSigner
        let sig = record.signature ?? ""

        switch outcome {
        case .landed:
            pendingSubmissionStore.clear(
                multisig: record.multisig,
                index: record.index,
                action: record.action,
                signer: record.signer
            )
            if isOtherMember {
                // AND-08 / AND-13: never attribute another member's landed execution as our own `.done`.
                if let identity = wallet?.identity {
                    await loadFreshProposal(identity: identity)
                } else {
                    phase = .blocked(read: read, reason: .closed("Executed. Nothing to sign."))
                }
                return
            }
            let refreshedAfter = await bestEffortRead(existing: nil)
            guard let effectiveRead = read ?? refreshedAfter else {
                phase = .failed(
                    read: nil,
                    word: SignRules.transactionUnknownHeadline,
                    message: SignRules.transactionUnknownMessage,
                    signature: sig,
                    unsettled: true,
                    pendingSigner: nil
                )
                return
            }
            let completedAt = nowProvider()
            phase = .done(read: effectiveRead, after: refreshedAfter, signature: sig, completedAtMs: completedAt)
            if let refreshedAfter {
                onCompleted?(refreshedAfter, sig)
            }
            if (action == .execute || action == .approveAndExecute) && SignRules.settlesByKeeper(effectiveRead.actions) {
                await refreshSettlement()
            }

        case .failedOnChain(let message, _):
            pendingSubmissionStore.clear(
                multisig: record.multisig,
                index: record.index,
                action: record.action,
                signer: record.signer
            )
            if isOtherMember {
                phase = .failed(
                    read: read,
                    word: SignRules.otherMemberExecutionFailedHeadline,
                    message: SignRules.otherMemberExecutionFailedMessage(record.signer),
                    signature: sig,
                    unsettled: false,
                    pendingSigner: record.signer
                )
            } else {
                phase = .failed(
                    read: read,
                    word: "Failed",
                    message: message,
                    signature: sig,
                    unsettled: false,
                    pendingSigner: nil
                )
            }

        case .expired:
            pendingSubmissionStore.clear(
                multisig: record.multisig,
                index: record.index,
                action: record.action,
                signer: record.signer
            )
            if isOtherMember {
                phase = .failed(
                    read: read,
                    word: SignRules.otherMemberExecutionExpiredHeadline,
                    message: SignRules.otherMemberExecutionExpiredMessage(record.signer),
                    signature: sig,
                    unsettled: false,
                    pendingSigner: record.signer
                )
            } else {
                phase = .failed(
                    read: read,
                    word: SignRules.transactionExpiredHeadline,
                    message: SignRules.transactionExpiredMessage,
                    signature: sig,
                    unsettled: false,
                    pendingSigner: nil
                )
            }

        case .staleAsymmetric(let observedStatus, _, _):
            // AND-09: settle asymmetric pruning past verified expiry ONLY via a matched two-endpoint proposal read.
            guard let proposalOutcome = try? await backend.readProposal(multisig: multisig, index: index),
                  case .verified(let verifiedRead) = proposalOutcome
            else {
                // Fail closed: keep pending record and report unsettled unknown.
                applyUnknownPending(record: record, isOtherMember: isOtherMember, sig: sig, read: read)
                return
            }
            pendingSubmissionStore.clear(
                multisig: record.multisig,
                index: record.index,
                action: record.action,
                signer: record.signer
            )
            if let err = observedStatus.err {
                if isOtherMember {
                    phase = .failed(
                        read: verifiedRead,
                        word: SignRules.otherMemberExecutionFailedHeadline,
                        message: SignRules.otherMemberExecutionFailedMessage(record.signer),
                        signature: sig,
                        unsettled: false,
                        pendingSigner: record.signer
                    )
                } else {
                    phase = .failed(
                        read: verifiedRead,
                        word: "Failed",
                        message: err,
                        signature: sig,
                        unsettled: false,
                        pendingSigner: nil
                    )
                }
            } else if Self.proposalReflectsAction(record.action, signer: record.signer, read: verifiedRead) {
                if isOtherMember {
                    if let identity = wallet?.identity {
                        await loadFreshProposal(identity: identity)
                    } else {
                        phase = .blocked(read: verifiedRead, reason: .closed("Executed. Nothing to sign."))
                    }
                } else {
                    let completedAt = nowProvider()
                    phase = .done(read: read ?? verifiedRead, after: verifiedRead, signature: sig, completedAtMs: completedAt)
                    onCompleted?(verifiedRead, sig)
                }
            } else if isOtherMember {
                phase = .failed(
                    read: verifiedRead,
                    word: SignRules.otherMemberExecutionExpiredHeadline,
                    message: SignRules.otherMemberExecutionExpiredMessage(record.signer),
                    signature: sig,
                    unsettled: false,
                    pendingSigner: record.signer
                )
            } else {
                phase = .failed(
                    read: verifiedRead,
                    word: SignRules.transactionExpiredHeadline,
                    message: SignRules.transactionExpiredMessage,
                    signature: sig,
                    unsettled: false,
                    pendingSigner: nil
                )
            }

        case .unknown:
            applyUnknownPending(record: record, isOtherMember: isOtherMember, sig: sig, read: read)
        }
    }

    private func applyUnknownPending(
        record: PendingSubmissionRecord,
        isOtherMember: Bool,
        sig: String,
        read: VerifiedSigningRead?
    ) {
        if isOtherMember {
            phase = .failed(
                read: read,
                word: SignRules.otherMemberExecutionHeadline,
                message: SignRules.otherMemberExecutionUnknownMessage(record.signer),
                signature: sig.isEmpty ? nil : sig,
                unsettled: true,
                pendingSigner: record.signer
            )
        } else {
            phase = .failed(
                read: read,
                word: SignRules.transactionUnknownHeadline,
                message: SignRules.transactionUnknownMessage,
                signature: sig.isEmpty ? nil : sig,
                unsettled: true,
                pendingSigner: nil
            )
        }
    }

    private func loadFreshProposal(identity: SignWalletIdentity) async {
        do {
            let outcome = try await backend.readProposal(multisig: multisig, index: index)
            switch outcome {
            case .endpointMismatch(let endpoints):
                phase = .blocked(read: nil, reason: .endpoints(endpoints: endpoints))
                return
            case .verified(let read):
                if let block = SignRules.blockFor(action: action, read: read, memberKey: identity.publicKey, nowMs: nowProvider()) {
                    phase = .blocked(read: read, reason: block)
                    return
                }
                try await prepareForReady(read: read, identity: identity, changed: false)
            }
        } catch let prepErr as SignPrepareError {
            applyPrepareError(prepErr, read: nil)
        } catch {
            phase = .error(read: nil, message: error.localizedDescription)
        }
    }

    private func bestEffortRead(existing: VerifiedSigningRead?) async -> VerifiedSigningRead? {
        if let existing { return existing }
        guard let outcome = try? await backend.readProposal(multisig: multisig, index: index),
              case .verified(let read) = outcome
        else {
            return nil
        }
        return read
    }

    private func prepareForReady(
        read: VerifiedSigningRead,
        identity: SignWalletIdentity,
        changed: Bool
    ) async throws {
        do {
            let prepared = try await backend.prepareTransactionWithExpiry(
                action: action,
                read: read,
                member: identity.publicKey
            )
            preparedLastValidBlockHeight = prepared.lastValidBlockHeight
            if let wallet, let tooLargeBlock = checkPayloadLimit(wallet: wallet, identity: identity, transaction: prepared.transaction) {
                phase = .blocked(read: read, reason: tooLargeBlock)
                return
            }
            phase = .ready(
                read: read,
                prepared: prepared.transaction,
                executeChecked: prepared.executeChecked,
                changed: changed
            )
        } catch let prepErr as SignPrepareError {
            applyPrepareError(prepErr, read: read)
        }
    }

    private func checkPayloadLimit(
        wallet: any SignWallet,
        identity: SignWalletIdentity,
        transaction: UnsignedTransaction
    ) -> SignBlockReason? {
        do {
            try wallet.preflightPayloadSize(transaction)
            return nil
        } catch let walletErr as SignWalletError {
            if case .payloadTooLarge(let byteLength, let limit) = walletErr {
                return .tooLarge(
                    walletName: identity.walletName,
                    byteLength: byteLength,
                    limit: limit,
                    webURL: SignRules.webProposalURL(host: webHost, multisig: multisig, index: index)
                )
            }
            return nil
        } catch {
            return nil
        }
    }

    private func applyPrepareError(_ error: SignPrepareError, read: VerifiedSigningRead?) {
        switch error {
        case .endpointMismatch(let endpoints):
            phase = .blocked(read: nil, reason: .endpoints(endpoints: endpoints))
        case .executeCheckFailed(let detail):
            phase = .blocked(read: read, reason: .executeCheck(detail: detail))
        case .timeLockNotReleased(let releaseAtChainMs):
            let localMs = read?.localTime(forChainMs: releaseAtChainMs) ?? releaseAtChainMs
            phase = .blocked(read: read, reason: .locked(releaseAtMs: localMs))
        case .refused(let detail):
            phase = .blocked(read: read, reason: .refused(detail))
        case .failed(let detail):
            phase = .error(read: read, message: detail)
        }
    }

    private static func proposalReflectsAction(
        _ action: SignSheetAction,
        signer: String,
        read: VerifiedSigningRead
    ) -> Bool {
        switch action {
        case .approve:
            return read.approved.contains(signer) || read.status == .approved || read.status == .executed
        case .reject:
            return read.rejected.contains(signer) || read.status == .rejected
        case .cancel:
            return read.cancelled.contains(signer) || read.status == .cancelled
        case .execute, .approveAndExecute:
            return read.status == .executed
        }
    }
}
