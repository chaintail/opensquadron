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

/// Device-side signing backend boundary: verified reads, local tx build, simulation gate, broadcast,
/// confirmation and keeper settlement status.
public protocol SignChainBackend: Sendable {
    func readProposal(multisig: String, index: String) async throws -> SignReadOutcome
    func prepareTransaction(
        action: SignSheetAction,
        read: VerifiedSigningRead,
        member: String
    ) async throws -> (transaction: UnsignedTransaction, executeChecked: Bool)
    func sendSignedTransaction(_ signedB64: String) async throws -> String
    func confirmSignature(_ signature: String) async throws -> RpcSignatureStatus
    func fetchSettlement(multisig: String, index: String) async throws -> Settlement?
}

public extension SignChainBackend {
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
        let blockhash = try await rpc.getLatestBlockhash(commitment: commitment).blockhash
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
                return (tx, false)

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
                return (tx, false)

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
                return (tx, false)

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
                return (tx, true)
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

    public func confirmSignature(_ signature: String) async throws -> RpcSignatureStatus {
        let deadline = nowProvider() + confirmTimeoutMs
        while nowProvider() <= deadline {
            let statuses = try await rpc.getSignatureStatuses([signature])
            if let status = statuses.first ?? nil {
                if status.err != nil {
                    return status
                }
                if status.confirmationStatus == .confirmed || status.confirmationStatus == .finalized {
                    return status
                }
            }
            try await Task.sleep(nanoseconds: pollIntervalNanoseconds)
        }
        throw SignPrepareError.failed("Confirmation timed out.")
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

/// Drives S11 through verified read -> local build & execute gate -> hold-to-confirm -> single
/// wallet session -> send -> confirm -> optional keeper settlement polling.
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
    public let sessionGuard: WalletSessionGuard
    public let webHost: String
    public let nowProvider: @Sendable () -> Int64
    public let onCompleted: ((VerifiedSigningRead, String) -> Void)?

    public init(
        multisig: String,
        index: String,
        action: SignSheetAction,
        projection: ProposalView? = nil,
        wallet: (any SignWallet)?,
        backend: any SignChainBackend,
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
        nowProvider: @escaping @Sendable () -> Int64 = { KitTime.unixMs(Date()) }
    ) {
        self.multisig = multisig
        self.index = index
        self.action = action
        self.projection = projection
        self.wallet = wallet
        self.backend = backend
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
        guard let identity = wallet?.identity else {
            phase = .blocked(read: nil, reason: .closed("Connect a wallet to vote"))
            return
        }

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
                    let rebuilt = try await backend.prepareTransaction(action: action, read: freshRead, member: identity.publicKey)
                    activeRead = freshRead
                    prepared = rebuilt.transaction
                    executeChecked = rebuilt.executeChecked
                    if prepared.byteLength > identity.maxDeeplinkBytes {
                        phase = .blocked(
                            read: activeRead,
                            reason: .tooLarge(
                                walletName: identity.walletName,
                                byteLength: prepared.byteLength,
                                limit: identity.maxDeeplinkBytes,
                                webURL: SignRules.webProposalURL(host: webHost, multisig: multisig, index: index)
                            )
                        )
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

        phase = .wallet(read: activeRead, walletName: identity.walletName)

        let walletResult: SignWalletResult
        do {
            walletResult = try await sessionGuard.runSingleTransaction {
                try await wallet.signTransaction(prepared)
            }
        } catch let walletErr as SignWalletError {
            switch walletErr {
            case .declined:
                phase = .failed(
                    read: activeRead,
                    word: "Not sent",
                    message: "The wallet closed before signing.",
                    signature: nil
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
                    signature: nil
                )
            }
            return
        } catch {
            phase = .failed(read: activeRead, word: "Not sent", message: error.localizedDescription, signature: nil)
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
            phase = .failed(read: activeRead, word: "Not sent", message: error.localizedDescription, signature: nil)
            return
        }

        phase = .sending(read: activeRead, signature: verifiedSig)

        let sentSig: String
        do {
            sentSig = try await backend.sendSignedTransaction(walletResult.signedTransactionB64)
            guard sentSig == verifiedSig else {
                throw SignPrepareError.failed("The RPC node returned an unexpected transaction signature.")
            }
            phase = .sending(read: activeRead, signature: sentSig)
            let status = try await backend.confirmSignature(sentSig)
            if let err = status.err {
                phase = .failed(read: activeRead, word: "Failed", message: err, signature: sentSig)
                return
            }
        } catch {
            phase = .failed(read: activeRead, word: "Not sent", message: error.localizedDescription, signature: verifiedSig)
            return
        }

        let refreshedAfter: VerifiedSigningRead?
        if case .verified(let next)? = try? await backend.readProposal(multisig: multisig, index: index) {
            refreshedAfter = next
        } else {
            refreshedAfter = nil
        }

        let completedAt = nowProvider()
        phase = .done(read: activeRead, after: refreshedAfter, signature: sentSig, completedAtMs: completedAt)
        if let refreshedAfter {
            onCompleted?(refreshedAfter, sentSig)
        }

        if (action == .execute || action == .approveAndExecute) && SignRules.settlesByKeeper(activeRead.actions) {
            await refreshSettlement()
        }
        _ = executeChecked
    }

    public func refreshSettlement() async {
        if let latest = try? await backend.fetchSettlement(multisig: multisig, index: index) {
            settlement = latest
        }
    }

    public func retry() async {
        await load()
    }

    private func prepareForReady(
        read: VerifiedSigningRead,
        identity: SignWalletIdentity,
        changed: Bool
    ) async throws {
        do {
            let prepared = try await backend.prepareTransaction(action: action, read: read, member: identity.publicKey)
            if prepared.transaction.byteLength > identity.maxDeeplinkBytes {
                phase = .blocked(
                    read: read,
                    reason: .tooLarge(
                        walletName: identity.walletName,
                        byteLength: prepared.transaction.byteLength,
                        limit: identity.maxDeeplinkBytes,
                        webURL: SignRules.webProposalURL(host: webHost, multisig: multisig, index: index)
                    )
                )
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
}
