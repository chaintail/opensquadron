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
    public let voteChecked: Bool
    public let vaultChecked: Bool
    public let lastValidBlockHeight: UInt64
    public let swapReview: StoredSwapReview?
    public let jupiterReview: StoredJupiterReview?

    public init(
        transaction: UnsignedTransaction,
        executeChecked: Bool,
        voteChecked: Bool = false,
        vaultChecked: Bool = false,
        lastValidBlockHeight: UInt64,
        swapReview: StoredSwapReview? = nil,
        jupiterReview: StoredJupiterReview? = nil
    ) {
        self.transaction = transaction
        self.executeChecked = executeChecked
        self.voteChecked = voteChecked
        self.vaultChecked = vaultChecked
        self.lastValidBlockHeight = lastValidBlockHeight
        self.swapReview = swapReview
        self.jupiterReview = jupiterReview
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
    func verifyMainnet() async throws
    func revalidateSwap(_ review: StoredSwapReview, state: VerifiedProposalState) async throws
    func revalidateJupiter(_ review: StoredJupiterReview, state: VerifiedProposalState) async throws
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
    func confirmSignatureWithExpiry(
        _ signature: String,
        lastValidBlockHeight: UInt64,
        signedTransactionB64: String?
    ) async throws -> SignatureCheckOutcome
    func fetchSettlement(multisig: String, index: String) async throws -> Settlement?
}

public extension SignChainBackend {
    // A disconnected or preview backend cannot establish a network identity.
    func verifyMainnet() async throws { throw MainnetVerificationError.unavailable }
    func revalidateSwap(_ review: StoredSwapReview, state: VerifiedProposalState) async throws {
        throw SwapError.unsafe
    }
    func revalidateJupiter(_ review: StoredJupiterReview, state: VerifiedProposalState) async throws {
        throw JupiterPositionError.changed
    }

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

    func confirmSignatureWithExpiry(
        _ signature: String,
        lastValidBlockHeight: UInt64,
        signedTransactionB64: String?
    ) async throws -> SignatureCheckOutcome {
        _ = signedTransactionB64
        return try await confirmSignatureWithExpiry(signature, lastValidBlockHeight: lastValidBlockHeight)
    }

    func fetchSettlement(multisig: String, index: String) async throws -> Settlement? {
        nil
    }
}

/// Real signing-path backend built on ChainCore's two-endpoint `SolanaRpcClient`, `ApproverFlow`,
/// `StoredMessages`, `ConfigDecoder`, `VoteTransactionBuilder` and `ExecuteTransactionBuilder`.
public final class ChainCoreSignBackend: SignChainBackend, @unchecked Sendable {
    public let rpc: SolanaRpcClient
    public let sender: TransactionSender
    public let broadcastConfig: TransactionBroadcastConfig
    public let commitment: Commitment
    public let programId: String
    public let decodeContext: DecodeContext
    public let configContext: ConfigContext
    public let nowProvider: @Sendable () -> Int64
    public let settlementProvider: (@Sendable (String, String) async throws -> Settlement?)?
    public let pollIntervalNanoseconds: UInt64
    public let confirmTimeoutMs: Int64
    private let core: EmbeddedCore?
    private let swapClient: JupiterBuildClient
    private let statsLock = NSLock()
    private var latestBroadcastStats: TransactionBroadcastStats?

    public init(
        rpc: SolanaRpcClient,
        commitment: Commitment = .confirmed,
        programId: String = SquadsPda.programId,
        decodeContext: DecodeContext = DecodeContext(),
        configContext: ConfigContext = ConfigContext(),
        core: EmbeddedCore? = nil,
        swapClient: JupiterBuildClient = JupiterBuildClient(),
        pollIntervalNanoseconds: UInt64 = UInt64(TransactionBroadcastConfig.defaultPollIntervalMs) * 1_000_000,
        confirmTimeoutMs: Int64 = TransactionBroadcastConfig.defaultConfirmTimeoutMs,
        resendIntervalMs: Int64 = TransactionBroadcastConfig.defaultResendIntervalMs,
        expiryPollIntervalMs: Int64? = nil,
        rpcTimeoutMs: Int64 = TransactionBroadcastConfig.defaultRpcTimeoutMs,
        nowProvider: @escaping @Sendable () -> Int64 = { KitTime.unixMs(Date()) },
        settlementProvider: (@Sendable (String, String) async throws -> Settlement?)? = nil
    ) {
        let pollMs = max(1, Int64(pollIntervalNanoseconds / 1_000_000))
        let resolvedExpiryPollMs = expiryPollIntervalMs ?? (
            pollMs == TransactionBroadcastConfig.defaultPollIntervalMs
                ? TransactionBroadcastConfig.defaultExpiryPollIntervalMs
                : pollMs * 2
        )
        let config = TransactionBroadcastConfig(
            resendIntervalMs: resendIntervalMs,
            confirmTimeoutMs: confirmTimeoutMs,
            pollIntervalMs: pollMs,
            expiryPollIntervalMs: resolvedExpiryPollMs,
            rpcTimeoutMs: rpcTimeoutMs,
            commitment: commitment
        )
        self.rpc = rpc
        self.broadcastConfig = config
        self.sender = TransactionSender(rpc: rpc, config: config)
        self.commitment = commitment
        self.programId = programId
        self.decodeContext = decodeContext
        self.configContext = configContext
        self.swapClient = swapClient
        self.core = core
        self.pollIntervalNanoseconds = pollIntervalNanoseconds
        self.confirmTimeoutMs = confirmTimeoutMs
        self.nowProvider = nowProvider
        self.settlementProvider = settlementProvider
    }

    public var lastBroadcastStats: TransactionBroadcastStats? {
        statsLock.withLock { latestBroadcastStats }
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

        let clockRead = try await rpc.readClock(commitment: commitment)
        guard clockRead.read.match, let agreedClock = clockRead.clock else {
            return .endpointMismatch(endpoints: clockRead.read.endpoints)
        }
        let (chainNowMs, invalidClock) = agreedClock.unixTimestamp.multipliedReportingOverflow(by: 1000)
        guard !invalidClock, chainNowMs > 0, chainNowMs < Int64.max / 2 else {
            throw SignPrepareError.refused("The verified chain clock is out of range.")
        }

        let rawTxData = try txInfo.decodedData()
        let storedAccount = try SquadsAccounts.decode(txInfo, programId: programId, core: core)
        let slot = verified.read.accounts.map(\.slot).max() ?? 0
        let (status, statusAtSec) = Self.mapStatus(decodedProposal.status)
        let isFinished = status == .executed || status == .rejected || status == .cancelled
        let stale = !isFinished && Self.isStale(index: index, staleTransactionIndex: decodedMultisig.staleTransactionIndex)
        let (statusAtMs, invalidTimestamp) = statusAtSec.multipliedReportingOverflow(by: 1000)
        guard !invalidTimestamp, statusAtMs >= 0, statusAtMs < Int64.max / 2 else {
            throw SignPrepareError.refused("The proposal timestamp is out of range.")
        }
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
            let vaultPda = try SquadsPda.vault(multisig: multisig, index: decodedVt.vaultIndex, programId: programId, core: core)
            let decodeResult: DecodeResult
            if programId == SquadsPda.programId, decodedVt.ephemeralSignerBumps.isEmpty,
               let swap = try? JupiterSwap.authenticate(resolved, vault: vaultPda.address, form: .stored) {
                decodeResult = try swap.decoded
            } else {
                decodeResult = try StoredMessages.decode(
                    decodedVt.message, lookupTables: lookupTables, context: decodeContext,
                    registry: createDecoderRegistry(core: core)
                )
            }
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
            let verifiedSlot = max(slot, lookupRead?.accounts.map(\.slot).max() ?? 0)
            // This read runs on opening the sheet, on the hold and on return
            // from the wallet. Preserve rejection and cancellation when a
            // multi-payment proof cannot be obtained.
            let paymentReview: StoredPaymentReview?
            if let payments = VaultPaymentSummary(decodeResult.actions), payments.payments.count > 1,
               programId == SquadsPda.programId {
                paymentReview = try? await StoredPaymentReview.read(
                    state: state, actions: decodeResult.actions, rpc: rpc, minimum: verifiedSlot
                )
                try Task.checkCancellation()
            } else { paymentReview = nil }
            return .verified(
                VerifiedSigningRead(
                    endpoints: verified.read.endpoints,
                    slot: verifiedSlot,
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
                    verifiedState: state,
                    paymentReview: paymentReview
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

    public func verifyMainnet() async throws { try await rpc.verifyMainnet() }

    public func revalidateSwap(_ review: StoredSwapReview, state: VerifiedProposalState) async throws {
        try await SwapProposalComposer(rpc: rpc, client: swapClient).revalidateStored(review, state: state)
    }

    public func revalidateJupiter(_ review: StoredJupiterReview, state: VerifiedProposalState) async throws {
        try await JupiterProposalComposer(rpc: rpc).revalidateStored(review, state: state)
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
            try await verifyMainnet()
            verifiedBlock = try await rpc.readVerifiedLatestBlockhash(commitment: commitment)
        } catch let network as MainnetVerificationError {
            throw SignPrepareError.refused(network.localizedDescription)
        } catch let rpcErr as RpcError {
            throw SignPrepareError.failed(rpcErr.localizedDescription)
        }
        let blockhash = verifiedBlock.blockhash
        do {
            if (action == .approve || action == .execute), !read.paymentsVerified {
                throw SignPrepareError.refused(SignRules.unverifiedPayments)
            }
            if (action == .approve || action == .execute), read.requiresJupiterProof {
                if let reason = read.jupiterRestriction { throw reason }
                guard let state = read.verifiedState, state.multisigAddress == read.multisig,
                      state.transactionIndex == read.index, programId == SquadsPda.programId
                else { throw JupiterPositionError.changed }
                let review = try await JupiterProposalComposer(rpc: rpc).prepareStored(
                    state, member: member, action: action == .approve ? .approve : .execute, hash: verifiedBlock
                )
                guard review.actions == read.actions, review.slot >= read.slot
                else { throw JupiterPositionError.changed }
                return PreparedSigningTransaction(
                    transaction: review.transaction, executeChecked: action == .execute,
                    voteChecked: action == .approve, vaultChecked: true,
                    lastValidBlockHeight: verifiedBlock.lastValidBlockHeight, jupiterReview: review
                )
            }
            if (action == .approve || action == .execute), read.requiresSwapProof {
                guard let state = read.verifiedState, state.multisigAddress == read.multisig,
                      state.transactionIndex == read.index, programId == SquadsPda.programId
                else { throw SignPrepareError.refused(SwapError.unsafe.localizedDescription) }
                let review = try await SwapProposalComposer(rpc: rpc, client: swapClient).prepareStored(
                    state, member: member, action: action == .approve ? .approve : .execute, hash: verifiedBlock
                )
                guard try review.swap.decoded.actions == read.actions, review.effects.slot >= read.slot
                else { throw SignPrepareError.refused(SwapError.changed.localizedDescription) }
                return PreparedSigningTransaction(
                    transaction: review.transaction, executeChecked: action == .execute,
                    voteChecked: action == .approve, vaultChecked: true,
                    lastValidBlockHeight: verifiedBlock.lastValidBlockHeight, swapReview: review
                )
            }
            switch action {
            case .approveAndExecute:
                throw SignPrepareError.refused("Approve first, then review execution separately.")

            case .approve, .reject, .cancel:
                guard let vote = ProposalVote(rawValue: action.rawValue) else {
                    throw SignPrepareError.refused("Unknown vote.")
                }
                let tx = try VoteTransactionBuilder.build(
                    multisig: read.multisig,
                    transactionIndex: read.index,
                    member: member,
                    vote: vote,
                    blockhash: blockhash,
                    programId: programId,
                    core: core
                )
                // Simulate only locally constructed bytes. The vault projection has zero
                // signatures and is never passed to a wallet or used to authorize execution.
                let checkVault = action == .approve && read.txKind == .vault
                if checkVault {
                    guard let state = read.verifiedState, let vault = read.vaultAddress,
                          state.multisigAddress == read.multisig, state.transactionIndex == read.index
                    else { throw SignPrepareError.refused("Missing verified vault instructions.") }
                    let envelope = try VaultReviewSimulation.envelope(
                        instructions: state.resolvedInstructions,
                        tables: state.lookupTables,
                        vault: vault,
                        payer: member,
                        blockhash: blockhash
                    )
                    try await checkSimulation(wire: envelope, slot: read.slot, label: "Vault")
                }
                try await checkSimulation(wire: tx.wireB64, slot: read.slot, label: "Vote")
                return PreparedSigningTransaction(
                    transaction: tx,
                    executeChecked: false,
                    voteChecked: true,
                    vaultChecked: checkVault,
                    lastValidBlockHeight: verifiedBlock.lastValidBlockHeight
                )

            case .execute:
                guard let state = read.verifiedState else {
                    throw SignPrepareError.refused("Config execute is not supported by the local vault execute builder.")
                }
                let (tx, simulation) = try await ApproverFlow.buildAndSimulateExecute(
                    rpc: rpc,
                    state: state,
                    member: member,
                    blockhash: blockhash,
                    commitment: commitment,
                    programId: programId,
                    core: core
                )
                guard simulation.slot >= read.slot else {
                    throw SignPrepareError.executeCheckFailed("Simulation predates the verified proposal. Check again.")
                }
                return PreparedSigningTransaction(
                    transaction: tx,
                    executeChecked: true,
                    lastValidBlockHeight: verifiedBlock.lastValidBlockHeight
                )
            }
        } catch let mismatch as VerificationMismatchError {
            throw SignPrepareError.endpointMismatch(endpoints: mismatch.read.endpoints)
        } catch let refusal as SwapError {
            throw SignPrepareError.refused(refusal.localizedDescription)
        } catch let refusal as JupiterPositionError {
            throw SignPrepareError.refused(refusal.localizedDescription)
        } catch let refusal as VaultProposalError {
            throw SignPrepareError.refused(refusal.localizedDescription)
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

    private func checkSimulation(wire: String, slot: UInt64, label: String) async throws {
        let result = try await rpc.simulate(
            txB64: wire,
            options: SimulateOptions(sigVerify: false, replaceRecentBlockhash: false, commitment: commitment)
        )
        guard result.slot >= slot, result.err == nil else {
            throw SignPrepareError.refused("\(label) simulation did not pass. Check the proposal again.")
        }
    }

    public func sendSignedTransaction(_ signedB64: String) async throws -> String {
        try await sender.broadcastFirstRound(signedB64: signedB64)
    }

    /// Reads signature status from both independent RPC endpoints and declares expiry ONLY when
    /// both endpoints return plausible, agreeing block heights strictly above `lastValidBlockHeight`
    /// followed by a post-height signature re-check on both endpoints (AND-07, AND-09).
    public func checkSignatureStatus(
        _ signature: String,
        lastValidBlockHeight: UInt64
    ) async throws -> SignatureCheckOutcome {
        try await verifyMainnet()
        return Self.mapConfirmationOutcome(
            try await sender.checkStatusOnce(
                signature: signature,
                lastValidBlockHeight: lastValidBlockHeight
            )
        )
    }

    /// Dual-endpoint signature check without block-height expiry (used to reconcile unreadable
    /// pending submission records that may be missing a trustworthy `lastValidBlockHeight`, AND-12).
    public func checkSignatureStatusWithoutExpiry(_ signature: String) async throws -> SignatureCheckOutcome {
        try await verifyMainnet()
        return Self.mapConfirmationOutcome(
            try await sender.checkStatusWithoutExpiry(signature: signature)
        )
    }

    public func confirmSignatureWithExpiry(
        _ signature: String,
        lastValidBlockHeight: UInt64
    ) async throws -> SignatureCheckOutcome {
        try await confirmSignatureWithExpiry(
            signature,
            lastValidBlockHeight: lastValidBlockHeight,
            signedTransactionB64: nil
        )
    }

    public func confirmSignatureWithExpiry(
        _ signature: String,
        lastValidBlockHeight: UInt64,
        signedTransactionB64: String?
    ) async throws -> SignatureCheckOutcome {
        try await verifyMainnet()
        let result = try await sender.confirm(
            signature: signature,
            lastValidBlockHeight: lastValidBlockHeight,
            signedB64: signedTransactionB64
        )
        statsLock.withLock { latestBroadcastStats = result.stats }
        return Self.mapConfirmationOutcome(result.outcome)
    }

    public func confirmSignature(_ signature: String) async throws -> RpcSignatureStatus {
        let checked = try await confirmSignatureWithExpiry(
            signature,
            lastValidBlockHeight: BlockhashExpiry.maxSafeInteger,
            signedTransactionB64: nil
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

    private static func mapConfirmationOutcome(_ outcome: TransactionConfirmationOutcome) -> SignatureCheckOutcome {
        switch outcome {
        case .landed(let status):
            return .landed(status)
        case .failedOnChain(let message, let status):
            return .failedOnChain(message: message, status: status)
        case .expired(let primaryHeight, let secondaryHeight):
            return .expired(primaryBlockHeight: primaryHeight, secondaryBlockHeight: secondaryHeight)
        case .staleAsymmetric(let observed, let primaryHeight, let secondaryHeight):
            return .staleAsymmetric(
                observedStatus: observed,
                primaryBlockHeight: primaryHeight,
                secondaryBlockHeight: secondaryHeight
            )
        case .unknown(let reason):
            return .unknown(reason: reason)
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
    private let broadcastLifecycle = ActiveBroadcastTaskBox()
    private var invalidated = false
    private var reviewedIdentity: SignWalletIdentity?
    private var operationID: UUID?
    private var awaitingRecord: PendingSubmissionRecord?
    @Published private(set) var voteChecked = false
    @Published private(set) var vaultChecked = false
    @Published private(set) var swapReview: StoredSwapReview?
    @Published private(set) var jupiterReview: StoredJupiterReview?
    var hasMarketReview: Bool { swapReview != nil || jupiterReview != nil }
    let swapForeground = CreationForeground()
    var isCurrentScope: @MainActor () -> Bool = { true }
    var onSubmissionChange: (@MainActor () -> Void)?

    func updateForeground(_ allowed: Bool) {
        if hasMarketReview, allowed != swapForeground.allowed { objectWillChange.send() }
        swapForeground.update(allowed)
    }

    func owns(_ record: PendingSubmissionRecord) -> Bool {
        guard !invalidated, record.multisig == multisig, record.index == index,
              record.action == action, reviewedIdentity?.publicKey == record.signer else { return false }
        switch phase {
        case .wallet: return record.stage == .awaitingWallet
        case .sending(_, let signature, _): return signature == record.signature
        default: return false
        }
    }

    func invalidate() {
        guard !invalidated else { return }
        invalidated = true
        operationID = nil
        swapForeground.cancel()
        broadcastLifecycle.cancelCurrent()
        cancelWalletRequest()
        acknowledged = false
        settlement = nil
        phase = .blocked(read: nil, reason: .closed("The signing context changed. Close this sheet and review again."))
    }

    private func cancelWalletRequest() {
        guard let record = awaitingRecord else { return }
        awaitingRecord = nil
        if case .wallet = phase, wallet?.identity == reviewedIdentity { wallet?.cancelPendingSign() }
        pendingSubmissionStore.clearIfMatching(record)
        onSubmissionChange?()
    }

    @discardableResult
    private func stillCurrent(_ identity: SignWalletIdentity) -> Bool {
        guard !invalidated, !Task.isCancelled, wallet?.identity == identity, isCurrentScope() else {
            invalidate()
            return false
        }
        return true
    }

    deinit {
        broadcastLifecycle.cancelCurrent()
    }

    /// Cancels any active broadcast/re-send loop immediately (for explicit cancellation or when the
    /// sign view disappears). Keeps any durable `.sending` record intact on disk so a relaunch or
    /// reopen watches the same signature without opening another wallet session.
    public func cancelActiveBroadcast() {
        broadcastLifecycle.cancelCurrent()
    }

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
        self.reviewedIdentity = wallet?.identity
        self.phase = previewPhase
        self.settlement = settlement
        self.acknowledged = acknowledged
    }

    private var blocksUnknownInstructions: Bool {
        action == .approve || action == .execute || action == .approveAndExecute
    }

    /// True only when hold-to-confirm may unlock for the current phase and warning state.
    public var canConfirmHold: Bool {
        guard !invalidated, operationID == nil, isCurrentScope(),
              let identity = reviewedIdentity, wallet?.identity == identity,
              case .ready(let read, _, let executeChecked, _) = phase,
              read.multisig == multisig, read.index == index,
              action != .approveAndExecute, action != .execute || executeChecked
        else { return false }
        if blocksUnknownInstructions && SignRules.hasUnknownInstruction(read.actions, flags: read.flags) {
            return false
        }
        if blocksUnknownInstructions && read.requiresSwapProof {
            guard let swapReview, swapReview.marketQuote.isFresh(), swapForeground.allowed else { return false }
        }
        if blocksUnknownInstructions && read.requiresJupiterProof {
            guard let jupiterReview, jupiterReview.isCurrent(now: nowProvider()), swapForeground.allowed else { return false }
        }
        if SignRules.needsAcknowledgement(action: action, read: read, projection: projection) {
            return acknowledged
        }
        return true
    }

    public func load() async {
        guard !invalidated, !phase.isBusy, operationID == nil else { return }
        let ticket = UUID()
        operationID = ticket
        defer { if operationID == ticket { operationID = nil } }
        voteChecked = false
        vaultChecked = false
        swapReview = nil
        jupiterReview = nil
        acknowledged = false
        phase = .checking
        // AND-08: disconnected sessions never reconcile another member's pending record.
        guard let identity = wallet?.identity else {
            phase = .blocked(read: nil, reason: .closed("Connect a wallet to vote"))
            return
        }
        guard stillCurrent(identity) else { return }
        reviewedIdentity = identity
        defer { onSubmissionChange?() }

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
        guard case .ready(let shown, let prepared, let executeChecked, _) = phase,
              let wallet, let identity = reviewedIdentity,
              stillCurrent(identity), canConfirmHold else { return }
        let ticket = UUID()
        operationID = ticket
        phase = .checking
        acknowledged = false
        defer {
            if operationID == ticket {
                operationID = nil
                onSubmissionChange?()
            }
        }
        if let conflict = pendingSubmissionStore.findConflict(
            multisig: multisig, index: index, action: action, signer: identity.publicKey
        ) {
            _ = await handlePendingConflict(conflict, identity: identity, existingRead: shown)
            return
        }

        // Verification is repeated even during the 20-second window. A stale prepared
        // transaction needs a new blockhash and simulation, followed by a new hold.
        guard let activeRead = await recheck(shown, identity: identity),
              operationID == ticket, stillCurrent(identity) else { return }
        let age = nowProvider().subtractingReportingOverflow(shown.readAtMs)
        if age.overflow || age.partialValue < 0 || age.partialValue > Self.staleReadWindowMs
            || !SignRules.sameShown(shown, activeRead) {
            do {
                try await prepareForReady(read: activeRead, identity: identity, changed: true)
            } catch {
                guard stillCurrent(identity) else { return }
                phase = .error(read: nil, message: "The proposal could not be refreshed. Check again.")
            }
            return
        }
        guard action != .execute || executeChecked else { return }

        // Recheck the durable record after the last suspension. A second sheet may have
        // claimed the same proposal while the verification requests were outstanding.
        if let conflict = pendingSubmissionStore.findConflict(
            multisig: multisig, index: index, action: action, signer: identity.publicKey
        ) {
            _ = await handlePendingConflict(conflict, identity: identity, existingRead: activeRead)
            return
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

        self.awaitingRecord = awaitingRecord
        phase = .wallet(read: activeRead, walletName: identity.walletName)
        onSubmissionChange?()

        let walletResult: SignWalletResult
        do {
            walletResult = try await sessionGuard.runSingleTransaction { @MainActor in
                guard self.operationID == ticket, self.stillCurrent(identity) else { throw CancellationError() }
                if let swap = self.swapReview {
                    guard self.swapForeground.allowed, swap.marketQuote.isFresh() else { throw SwapError.expired }
                }
                if let jupiter = self.jupiterReview {
                    guard self.swapForeground.allowed, jupiter.isCurrent(now: self.nowProvider())
                    else { throw JupiterPositionError.stale }
                }
                return try await wallet.signTransaction(prepared)
            }
        } catch let walletErr as SignWalletError {
            // Sign-only wallet never broadcasts; clear awaiting-wallet record on decline/pre-sign error.
            guard operationID == ticket, stillCurrent(identity) else { return }
            self.awaitingRecord = nil
            pendingSubmissionStore.clearIfMatching(awaitingRecord)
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
            case .linkTooLarge(let bytes, let limit):
                phase = .blocked(read: activeRead, reason: .linkTooLarge(
                    walletName: identity.walletName, byteLength: bytes, limit: limit,
                    webURL: SignRules.webProposalURL(host: webHost, multisig: multisig, index: index)
                ))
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
            guard operationID == ticket, stillCurrent(identity) else { return }
            self.awaitingRecord = nil
            pendingSubmissionStore.clearIfMatching(awaitingRecord)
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

        guard operationID == ticket, stillCurrent(identity), owns(awaitingRecord) else { return }
        let verifiedSig: String
        do {
            verifiedSig = try SignedTransactionVerifier.verify(
                unsigned: prepared,
                returned: walletResult,
                expectedMemberKey: identity.publicKey
            )
        } catch {
            guard operationID == ticket, stillCurrent(identity) else { return }
            self.awaitingRecord = nil
            pendingSubmissionStore.clearIfMatching(awaitingRecord)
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

        // A successful sign-only callback is still revocable until the first network send.
        guard let finalRead = await recheck(activeRead, identity: identity),
              operationID == ticket, stillCurrent(identity)
        else {
            if operationID == ticket { cancelWalletRequest() }
            return
        }
        guard SignRules.sameShown(activeRead, finalRead),
              pendingSubmissionStore.load(multisig: multisig, index: index, action: action, signer: identity.publicKey) == awaitingRecord
        else {
            cancelWalletRequest()
            phase = .blocked(read: nil, reason: .closed("The proposal changed in the wallet. Nothing was sent. Review again."))
            return
        }
        self.awaitingRecord = nil
        await persistAndBroadcastSigned(
            signedTransactionB64: walletResult.signedTransactionB64,
            verifiedSignature: verifiedSig,
            lastValidBlockHeight: preparedLastValidBlockHeight,
            activeRead: activeRead,
            memberKey: identity.publicKey
        )
    }

    private func recheck(_ shown: VerifiedSigningRead, identity: SignWalletIdentity) async -> VerifiedSigningRead? {
        let ticket = operationID
        do {
            let outcome = try await backend.readProposal(multisig: multisig, index: index)
            // This check runs once on hold and again after the sign-only wallet returns.
            try await backend.verifyMainnet()
            guard operationID == ticket, stillCurrent(identity) else { return nil }
            switch outcome {
            case .endpointMismatch(let endpoints):
                phase = .blocked(read: nil, reason: .endpoints(endpoints: endpoints))
            case .verified(let read):
                guard read.multisig == multisig, read.index == index, read.endpoints == shown.endpoints,
                      read.slot >= shown.slot else {
                    phase = .blocked(read: nil, reason: .endpoints(endpoints: read.endpoints))
                    return nil
                }
                if let block = SignRules.blockFor(
                    action: action, read: read, memberKey: identity.publicKey, nowMs: nowProvider()
                ) {
                    phase = .blocked(read: read, reason: block)
                    return nil
                }
                if blocksUnknownInstructions && (shown.requiresSwapProof || read.requiresSwapProof) {
                    guard let proof = swapReview, let state = read.verifiedState,
                          proof.member == identity.publicKey, SignRules.sameShown(shown, read)
                    else { throw SwapError.changed }
                    repeat {
                        try await swapForeground.wait()
                        try await backend.revalidateSwap(proof, state: state)
                        guard operationID == ticket, stillCurrent(identity) else { return nil }
                    } while !swapForeground.allowed
                    guard proof.marketQuote.isFresh() else { throw SwapError.expired }
                }
                if blocksUnknownInstructions && (shown.requiresJupiterProof || read.requiresJupiterProof) {
                    guard let proof = jupiterReview, let state = read.verifiedState,
                          proof.member == identity.publicKey, SignRules.sameShown(shown, read)
                    else { throw JupiterPositionError.changed }
                    repeat {
                        try await swapForeground.wait()
                        try await backend.revalidateJupiter(proof, state: state)
                        guard operationID == ticket, stillCurrent(identity) else { return nil }
                    } while !swapForeground.allowed
                    guard proof.isCurrent(now: nowProvider()) else { throw JupiterPositionError.stale }
                }
                return read
            }
        } catch let reason as JupiterPositionError {
            guard operationID == ticket, stillCurrent(identity) else { return nil }
            phase = .blocked(read: nil, reason: .refused(reason.localizedDescription))
        } catch let swap as SwapError {
            guard operationID == ticket, stillCurrent(identity) else { return nil }
            phase = .blocked(read: nil, reason: .refused(swap.localizedDescription))
        } catch let network as MainnetVerificationError {
            guard operationID == ticket, stillCurrent(identity) else { return nil }
            phase = .blocked(read: nil, reason: .refused(network.localizedDescription))
        } catch {
            guard operationID == ticket, stillCurrent(identity) else { return nil }
            phase = .error(read: nil, message: "The latest proposal could not be verified. Nothing was sent.")
        }
        return nil
    }

    public func refreshSettlement() async {
        if let latest = try? await backend.fetchSettlement(multisig: multisig, index: index), !invalidated, isCurrentScope() {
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
            operationID = nil
            cancelWalletRequest()
            phase = .checking
            await load()
            return
        }
        guard !invalidated, operationID == nil else { return }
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
            // A failed write cannot authorize a send. Remove only the original sign-only record.
            if let original = pendingSubmissionStore.load(multisig: multisig, index: index, action: action, signer: memberKey),
               original.stage == .awaitingWallet {
                pendingSubmissionStore.clearIfMatching(original)
            }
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
        onSubmissionChange?()

        let broadcastTask = Task { @MainActor [weak self] in
            guard let self else { return }
            await self.runBroadcastAndConfirm(
                signedTransactionB64: signedTransactionB64,
                verifiedSignature: verifiedSignature,
                lastValidBlockHeight: lastValidBlockHeight,
                sendingRecord: sendingRecord,
                activeRead: activeRead,
                memberKey: memberKey
            )
        }
        broadcastLifecycle.set(broadcastTask)
        await withTaskCancellationHandler {
            await broadcastTask.value
        } onCancel: {
            broadcastTask.cancel()
        }
        broadcastLifecycle.clearIfMatching(broadcastTask)
    }

    private func runBroadcastAndConfirm(
        signedTransactionB64: String,
        verifiedSignature: String,
        lastValidBlockHeight: UInt64,
        sendingRecord: PendingSubmissionRecord,
        activeRead: VerifiedSigningRead,
        memberKey: String
    ) async {
        guard let identity = reviewedIdentity, stillCurrent(identity), owns(sendingRecord) else { return }
        var unexpectedSignatureReply = false
        do {
            let sentSig = try await backend.sendSignedTransaction(signedTransactionB64)
            if sentSig != verifiedSignature {
                unexpectedSignatureReply = true
            }
        } catch is CancellationError {
            return
        } catch {
            if Task.isCancelled { return }
            if TransactionSender.isDefiniteFirstRoundRefusal(error) {
                // Explicit preflight/method refusal on every attempted endpoint: confirm neither
                // endpoint saw the signature before clearing pending state and reporting "Not sent".
                let check: SignatureCheckOutcome
                do {
                    check = try await backend.checkSignatureStatusWithoutExpiry(verifiedSignature)
                } catch is CancellationError {
                    return
                } catch {
                    check = .unknown(reason: BlockhashExpiry.unknownReason)
                }
                if Task.isCancelled { return }
                switch check {
                case .landed, .failedOnChain:
                    await applySettlementOutcome(check, record: sendingRecord, connectedSigner: memberKey, read: activeRead)
                default:
                    pendingSubmissionStore.clearIfMatching(sendingRecord)
                    phase = .failed(
                        read: activeRead,
                        word: "Not sent",
                        message: error.localizedDescription,
                        signature: nil,
                        unsettled: false,
                        pendingSigner: nil
                    )
                }
                return
            }
            // Ambiguous round-1 failure (timeout, network error, HTTP 5xx, -32005, AlreadyProcessed):
            // never report "Not sent"; keep the pending record and continue bounded confirmation
            // with identical-byte re-sending (matching web FIX-SEND).
        }

        if Task.isCancelled { return }

        let confirmOutcome: SignatureCheckOutcome
        do {
            if unexpectedSignatureReply {
                confirmOutcome = try await backend.checkSignatureStatus(
                    verifiedSignature,
                    lastValidBlockHeight: lastValidBlockHeight
                )
            } else {
                confirmOutcome = try await backend.confirmSignatureWithExpiry(
                    verifiedSignature,
                    lastValidBlockHeight: lastValidBlockHeight,
                    signedTransactionB64: signedTransactionB64
                )
            }
        } catch is CancellationError {
            return
        } catch {
            if Task.isCancelled { return }
            confirmOutcome = .unknown(reason: BlockhashExpiry.unknownReason)
        }

        if Task.isCancelled { return }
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
                // A cold return cannot prove which proposal this signer previously reviewed.
                // Leave the record in place until the member explicitly dismisses it.
                phase = .blocked(
                    read: nil,
                    reason: .closed("Wallet review interrupted. Return to Proposals, dismiss the request and review again.")
                )
                return true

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
                guard stillCurrent(identity) else { return true }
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
        guard let identity = reviewedIdentity, stillCurrent(identity) else { return }
        let isOtherMember = record.signer != connectedSigner
        let sig = record.signature ?? ""

        switch outcome {
        case .landed:
            pendingSubmissionStore.clearIfMatching(record)
            if isOtherMember || record.action != action {
                // A pending action and the requested action may differ. Never relabel a prior vote.
                // AND-08 / AND-13: never attribute another member's landed execution as our own `.done`.
                if let identity = wallet?.identity {
                    await loadFreshProposal(identity: identity)
                } else {
                    phase = .blocked(read: read, reason: .closed("Executed. Nothing to sign."))
                }
                return
            }
            let refreshedAfter = await bestEffortRead(existing: nil)
            guard stillCurrent(identity) else { return }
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
            pendingSubmissionStore.clearIfMatching(record)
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
            pendingSubmissionStore.clearIfMatching(record)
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
                  case .verified(let verifiedRead) = proposalOutcome,
                  verifiedRead.multisig == multisig, verifiedRead.index == index, stillCurrent(identity)
            else {
                // Fail closed: keep pending record and report unsettled unknown.
                applyUnknownPending(record: record, isOtherMember: isOtherMember, sig: sig, read: read)
                return
            }
            pendingSubmissionStore.clearIfMatching(record)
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
                if isOtherMember || record.action != action {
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
            guard stillCurrent(identity) else { return }
            switch outcome {
            case .endpointMismatch(let endpoints):
                phase = .blocked(read: nil, reason: .endpoints(endpoints: endpoints))
                return
            case .verified(let read):
                guard read.multisig == multisig, read.index == index else {
                    phase = .blocked(read: nil, reason: .refused("Proposal identity mismatch."))
                    return
                }
                if let block = SignRules.blockFor(action: action, read: read, memberKey: identity.publicKey, nowMs: nowProvider()) {
                    phase = .blocked(read: read, reason: block)
                    return
                }
                try await prepareForReady(read: read, identity: identity, changed: false)
            }
        } catch let prepErr as SignPrepareError {
            guard stillCurrent(identity) else { return }
            applyPrepareError(prepErr, read: nil)
        } catch {
            guard stillCurrent(identity) else { return }
            phase = .error(read: nil, message: "The proposal could not be verified. Check both network connections.")
        }
    }

    private func bestEffortRead(existing: VerifiedSigningRead?) async -> VerifiedSigningRead? {
        if let existing { return existing }
        guard let outcome = try? await backend.readProposal(multisig: multisig, index: index),
              case .verified(let read) = outcome,
              read.index == index, read.multisig == multisig,
              Set(read.endpoints).count == 2, !invalidated, isCurrentScope()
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
            guard stillCurrent(identity) else { return }
            guard action != .execute || prepared.executeChecked else {
                phase = .blocked(read: read, reason: .executeCheck(detail: "Execution must pass simulation."))
                return
            }
            guard prepared.transaction.requiredSigners == [identity.publicKey] else {
                phase = .blocked(read: nil, reason: .refused("The signer did not match the reviewed wallet."))
                return
            }
            if blocksUnknownInstructions && read.requiresSwapProof {
                guard let review = prepared.swapReview, review.transaction == prepared.transaction,
                      review.action == (action == .approve ? .approve : .execute),
                      review.member == identity.publicKey, review.marketQuote.isFresh(),
                      review.swap.vault == read.vaultAddress, review.blockhash.lastValidBlockHeight == prepared.lastValidBlockHeight,
                      try review.swap.decoded.actions == read.actions, prepared.vaultChecked
                else {
                    phase = .blocked(read: read, reason: .refused(SwapError.unsafe.localizedDescription))
                    return
                }
                swapReview = review
            } else { swapReview = nil }
            if blocksUnknownInstructions && read.requiresJupiterProof {
                guard let review = prepared.jupiterReview, review.transaction == prepared.transaction,
                      review.action == (action == .approve ? .approve : .execute),
                      review.member == identity.publicKey, review.isCurrent(now: nowProvider()),
                      review.index == read.index, review.desk.target.multisig == read.multisig,
                      review.desk.target.vault == read.vaultAddress, review.desk.endpoints == read.endpoints,
                      review.blockhash.lastValidBlockHeight == prepared.lastValidBlockHeight,
                      review.actions == read.actions, review.slot >= read.slot, prepared.vaultChecked,
                      action != .approve || prepared.voteChecked
                else {
                    phase = .blocked(read: read, reason: .refused(JupiterPositionError.changed.localizedDescription))
                    return
                }
                jupiterReview = review
            } else { jupiterReview = nil }
            voteChecked = prepared.voteChecked
            vaultChecked = prepared.vaultChecked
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
            guard stillCurrent(identity) else { return }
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
            if case .linkTooLarge(let bytes, let limit) = walletErr {
                return .linkTooLarge(
                    walletName: identity.walletName, byteLength: bytes, limit: limit,
                    webURL: SignRules.webProposalURL(host: webHost, multisig: multisig, index: index)
                )
            }
            if case .payloadTooLarge(let byteLength, let limit) = walletErr {
                return .tooLarge(
                    walletName: identity.walletName,
                    byteLength: byteLength,
                    limit: limit,
                    webURL: SignRules.webProposalURL(host: webHost, multisig: multisig, index: index)
                )
            }
            return .refused(walletErr.localizedDescription)
        } catch {
            return .refused("The wallet could not verify this request.")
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

private final class ActiveBroadcastTaskBox: @unchecked Sendable {
    private let lock = NSLock()
    private var currentTask: Task<Void, Never>?

    func set(_ task: Task<Void, Never>) {
        let previous: Task<Void, Never>? = lock.withLock {
            let old = currentTask
            currentTask = task
            return old
        }
        previous?.cancel()
    }

    func clearIfMatching(_ task: Task<Void, Never>) {
        lock.withLock {
            if currentTask == task {
                currentTask = nil
            }
        }
    }

    func cancelCurrent() {
        let toCancel: Task<Void, Never>? = lock.withLock {
            let task = currentTask
            currentTask = nil
            return task
        }
        toCancel?.cancel()
    }
}
