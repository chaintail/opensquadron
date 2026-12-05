import ChainCore
import CryptoKit
import Foundation

/// Errors raised when the real two-endpoint RPC/signing composition cannot be constructed.
/// Never falls back silently to stub or fixture implementations.
public enum LiveCompositionError: Error, Equatable, LocalizedError, Sendable {
    case missingSecondaryEndpoint
    case sameProviderEndpoints
    case invalidEndpoint(String)

    public var errorDescription: String? {
        switch self {
        case .missingSecondaryEndpoint:
            return "Configure two independent RPC endpoints in Settings to sign."
        case .sameProviderEndpoints:
            return "Both endpoints are the same provider. Use two providers in Settings."
        case .invalidEndpoint(let detail):
            return detail
        }
    }
}

/// Builds the real two-endpoint RPC client and `ChainCoreSignBackend` from `AppSettings`.
public enum LiveChainComposition {
    /// Maximum accounts requested in a single `getMultipleAccounts` verification batch.
    /// Keyless `solana-rpc.publicnode.com` accepts at most 10 accounts per request.
    public static let defaultVerifiedBatchSize = 10

    /// Validates both endpoints up front (HTTPS, valid DNS hosts, distinct providers) and returns a
    /// real two-endpoint `SolanaRpcClient`. Throws `LiveCompositionError` if invalid.
    public static func makeRpcClient(
        settings: AppSettings,
        transport: (any RpcTransport)? = nil,
        commitment: Commitment = .confirmed
    ) throws -> SolanaRpcClient {
        let primary = settings.primaryEndpoint.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let secondaryRaw = settings.secondaryEndpoint?.trimmingCharacters(in: .whitespacesAndNewlines),
              !secondaryRaw.isEmpty
        else {
            throw LiveCompositionError.missingSecondaryEndpoint
        }
        guard !SettingsProbe.sameProvider(primary, secondaryRaw) else {
            throw LiveCompositionError.sameProviderEndpoints
        }
        guard let primaryURL = URL(string: primary),
              let secondaryURL = URL(string: secondaryRaw)
        else {
            throw LiveCompositionError.invalidEndpoint("Configure two valid HTTPS RPC endpoints in Settings.")
        }
        do {
            let pDomain = try SolanaRpcClient.providerDomain(primaryURL)
            let sDomain = try SolanaRpcClient.providerDomain(secondaryURL)
            guard pDomain != sDomain else {
                throw LiveCompositionError.sameProviderEndpoints
            }
            return try SolanaRpcClient(
                endpoint: primary,
                verificationEndpoint: secondaryRaw,
                transport: transport,
                defaultCommitment: commitment
            )
        } catch let err as LiveCompositionError {
            throw err
        } catch let rpcErr as RpcError {
            if case .sameProviderDomain = rpcErr {
                throw LiveCompositionError.sameProviderEndpoints
            }
            throw LiveCompositionError.invalidEndpoint(rpcErr.localizedDescription)
        } catch {
            throw LiveCompositionError.invalidEndpoint(error.localizedDescription)
        }
    }

    /// Constructs the real `ChainCoreSignBackend` backed by two independent RPC endpoints.
    public static func makeSignBackend(
        settings: AppSettings,
        transport: (any RpcTransport)? = nil,
        commitment: Commitment = .confirmed,
        nowProvider: @escaping @Sendable () -> Int64 = { KitTime.unixMs(Date()) }
    ) throws -> ChainCoreSignBackend {
        let rpc = try makeRpcClient(settings: settings, transport: transport, commitment: commitment)
        return ChainCoreSignBackend(
            rpc: rpc,
            commitment: commitment,
            nowProvider: nowProvider
        )
    }

    /// Constructs a dual-endpoint reader with indexed-method routing (`getProgramAccounts`) and
    /// chunked two-endpoint `readVerified` verification for every listed account.
    public static func makeReader(
        settings: AppSettings,
        transport: (any RpcTransport)? = nil,
        commitment: Commitment = .confirmed,
        maxVerifiedBatchSize: Int = defaultVerifiedBatchSize,
        nowProvider: @escaping @Sendable () -> Int64 = { KitTime.unixMs(Date()) }
    ) throws -> VerifiedDualEndpointReader {
        let primary = settings.primaryEndpoint.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let secondary = settings.secondaryEndpoint?.trimmingCharacters(in: .whitespacesAndNewlines),
              !secondary.isEmpty
        else {
            throw LiveCompositionError.missingSecondaryEndpoint
        }
        let dualRpc = try makeRpcClient(settings: settings, transport: transport, commitment: commitment)
        let secondaryRpc = try SolanaRpcClient(
            endpoint: secondary,
            verificationEndpoint: nil,
            transport: transport,
            defaultCommitment: commitment
        )
        return VerifiedDualEndpointReader(
            primaryEndpoint: primary,
            secondaryEndpoint: secondary,
            dualRpc: dualRpc,
            secondaryOnlyRpc: secondaryRpc,
            commitment: commitment,
            maxVerifiedBatchSize: maxVerifiedBatchSize,
            nowProvider: nowProvider
        )
    }
}

/// Outcome of loading a squadron's home snapshot and verified proposals directly from two RPC endpoints.
public struct VerifiedSquadronHomeRead: Sendable {
    public let snapshot: SquadronSnapshot
    public let overview: SquadronOverview
    public let proposals: [ProposalView]
    public let listingEndpoint: String?
    public let vault0Lamports: String
    public let chainNowMs: Int64
}

/// Dual-endpoint chain reader that routes indexed listing queries (`getProgramAccounts`) to
/// whichever configured endpoint supports them, then reads EVERY listed account on BOTH
/// independent endpoints via `readVerified` in bounded chunks (`<= 10` accounts per batch).
public final class VerifiedDualEndpointReader: Sendable {
    public let primaryEndpoint: String
    public let secondaryEndpoint: String
    public let dualRpc: SolanaRpcClient
    public let secondaryOnlyRpc: SolanaRpcClient
    public let commitment: Commitment
    public let maxVerifiedBatchSize: Int
    public let programId: String
    public let nowProvider: @Sendable () -> Int64

    private static let proposalDiscriminatorB58: String = {
        let digest = SHA256.hash(data: Data("account:Proposal".utf8))
        return Base58.encode(Data(digest.prefix(8)))
    }()

    public init(
        primaryEndpoint: String,
        secondaryEndpoint: String,
        dualRpc: SolanaRpcClient,
        secondaryOnlyRpc: SolanaRpcClient,
        commitment: Commitment = .confirmed,
        maxVerifiedBatchSize: Int = LiveChainComposition.defaultVerifiedBatchSize,
        programId: String = SquadsPda.programId,
        nowProvider: @escaping @Sendable () -> Int64 = { KitTime.unixMs(Date()) }
    ) {
        self.primaryEndpoint = primaryEndpoint
        self.secondaryEndpoint = secondaryEndpoint
        self.dualRpc = dualRpc
        self.secondaryOnlyRpc = secondaryOnlyRpc
        self.commitment = commitment
        self.maxVerifiedBatchSize = max(1, min(100, maxVerifiedBatchSize))
        self.programId = programId
        self.nowProvider = nowProvider
    }

    /// Reads `addresses` on BOTH independent RPC endpoints in chunks of at most `maxVerifiedBatchSize`,
    /// comparing every account byte for byte. Any disagreement throws `VerificationMismatchError`.
    public func readVerifiedAccounts(
        _ addresses: [String],
        commitment: Commitment? = nil
    ) async throws -> VerifiedReadResult {
        let eff = commitment ?? self.commitment
        if addresses.isEmpty {
            return VerifiedReadResult(
                accounts: [],
                read: RpcVerifiedRead(accounts: [], endpoints: [primaryEndpoint, secondaryEndpoint], match: true)
            )
        }
        var allAccounts: [RpcAccountInfo?] = []
        var allDigests: [VerifiedAccountDigest] = []
        var endpoints: [String]? = nil
        allAccounts.reserveCapacity(addresses.count)
        allDigests.reserveCapacity(addresses.count)

        var offset = 0
        while offset < addresses.count {
            let end = min(offset + maxVerifiedBatchSize, addresses.count)
            let chunk = Array(addresses[offset..<end])
            let part = try await dualRpc.readVerified(chunk, commitment: eff)
            if let existing = endpoints, existing != part.read.endpoints {
                throw RpcError.protocolViolation("Verification endpoints changed during chunked read")
            }
            endpoints = part.read.endpoints
            allAccounts.append(contentsOf: part.accounts)
            allDigests.append(contentsOf: part.read.accounts)
            offset = end
        }

        return VerifiedReadResult(
            accounts: allAccounts,
            read: RpcVerifiedRead(
                accounts: allDigests,
                endpoints: endpoints ?? [primaryEndpoint, secondaryEndpoint],
                match: true
            )
        )
    }

    /// Lists program accounts from whichever of the two endpoints supports `getProgramAccounts`,
    /// using the listing strictly to discover addresses, then reads every discovered account on
    /// BOTH endpoints via `readVerifiedAccounts`.
    public func discoverAndVerifyProgramAccounts(
        programId: String,
        filters: [ProgramAccountFilter],
        commitment: Commitment? = nil,
        maxAccounts: Int? = nil
    ) async throws -> (listedByEndpoint: String, accounts: [RpcAccountInfo], read: RpcVerifiedRead?) {
        let eff = commitment ?? self.commitment
        let (listedBy, discovered) = try await listProgramAccountsWithRouting(
            programId: programId,
            filters: filters,
            commitment: eff
        )

        var seen = Set<String>()
        var addresses: [String] = []
        for row in discovered {
            if seen.insert(row.address).inserted {
                addresses.append(row.address)
            }
            if let maxAccounts, addresses.count >= maxAccounts {
                break
            }
        }
        if addresses.isEmpty {
            return (listedBy, [], nil)
        }

        let verified = try await readVerifiedAccounts(addresses, commitment: eff)
        let present = verified.accounts.compactMap { $0 }
        return (listedBy, present, verified.read)
    }

    /// Largest context-slot gap accepted when comparing the live Clock sysvar between two endpoints
    /// (matches `packages/solana/src/clock.ts`).
    public static let maxClockSlotGap: UInt64 = 150
    /// Largest Clock `unix_timestamp` gap in seconds accepted between two endpoints.
    public static let maxClockSecondsGap: Int64 = 150

    /// Reads the Clock sysvar from BOTH independent endpoints under the Clock agreement rule
    /// (`packages/solana/src/clock.ts`): both must return the 40-byte Clock owned by the Sysvar
    /// program, with slot gap <= 150 and timestamp gap <= 150s; returns the earlier timestamp in ms.
    public func readVerifiedClock(commitment: Commitment? = nil) async throws -> Int64 {
        let eff = commitment ?? self.commitment
        let clockAddr = ApproverFlow.clockSysvarAddress
        let primaryClock = try await dualRpc.getAccounts([clockAddr], commitment: eff).first ?? nil
        let secondaryClock = try await secondaryOnlyRpc.getAccounts([clockAddr], commitment: eff).first ?? nil

        guard let a = Self.parseClockAccount(primaryClock),
              let b = Self.parseClockAccount(secondaryClock)
        else {
            throw VerificationMismatchError(read: RpcVerifiedRead(
                accounts: [],
                endpoints: [primaryEndpoint, secondaryEndpoint],
                match: false
            ))
        }
        let slotGap = a.slot >= b.slot ? a.slot - b.slot : b.slot - a.slot
        let tsGap = a.unixTimestamp >= b.unixTimestamp ? a.unixTimestamp - b.unixTimestamp : b.unixTimestamp - a.unixTimestamp
        guard slotGap <= Self.maxClockSlotGap, tsGap <= Self.maxClockSecondsGap else {
            throw VerificationMismatchError(read: RpcVerifiedRead(
                accounts: [],
                endpoints: [primaryEndpoint, secondaryEndpoint],
                match: false
            ))
        }
        let earlierSec = min(a.unixTimestamp, b.unixTimestamp)
        return earlierSec * 1000
    }

    /// Loads the Home screen and Proposals read-only chain state for `multisig` directly from the
    /// two independent RPC endpoints:
    /// 1. Verified multisig + vault 0 read byte for byte on BOTH endpoints, plus Clock sysvar under
    ///    the Clock agreement rule (`<= 150` slot/second gap, earlier timestamp).
    /// 2. Method-routed proposal listing (`getProgramAccounts` on whichever endpoint supports it,
    ///    with a bounded PDA index fallback only if both refuse indexed queries).
    /// 3. Every listed proposal and transaction PDA re-read and verified byte for byte on BOTH
    ///    endpoints in `<= maxVerifiedBatchSize` batches, then decoded locally with `ChainCore`.
    public func loadSquadronHomeAndProposals(
        multisig: String,
        maxProposals: Int = 10
    ) async throws -> VerifiedSquadronHomeRead {
        let vault0 = try SquadsPda.vault(multisig: multisig, index: 0, programId: programId)
        let head = try await readVerifiedAccounts([multisig, vault0.address])
        guard let msInfo = head.accounts[0] else {
            throw SignPrepareError.failed("Squadron account was not found on both endpoints.")
        }
        let chainNowMs = try await readVerifiedClock()
        let decodedMultisig = try SquadsAccounts.decodeVerifiedMultisig(msInfo, programId: programId)
        let vault0Lamports = head.accounts[1]?.lamports ?? "0"
        let highestIndex = UInt64(decodedMultisig.transactionIndex) ?? 0

        let snapshot = try Self.makeSnapshot(
            multisigAddress: multisig,
            account: decodedMultisig,
            vault0Address: vault0.address,
            slot: msInfo.slot
        )

        var listingEndpoint: String? = nil
        var candidateIndexes: [String] = []

        if highestIndex > 0 && maxProposals > 0 {
            let filters: [ProgramAccountFilter] = [
                .memcmp(offset: 0, bytesB58: Self.proposalDiscriminatorB58),
                .memcmp(offset: 8, bytesB58: multisig),
            ]
            do {
                let (endpointUsed, rows) = try await listProgramAccountsWithRouting(
                    programId: programId,
                    filters: filters,
                    commitment: commitment
                )
                listingEndpoint = endpointUsed
                var parsedIndexes: [UInt64] = []
                var seenIdx = Set<UInt64>()
                for row in rows {
                    if case .proposal(let prop) = try? SquadsAccounts.decode(row, expectedType: .proposal, programId: programId),
                       prop.multisig == multisig,
                       let idxNum = UInt64(prop.transactionIndex),
                       idxNum >= 1 && idxNum <= highestIndex,
                       seenIdx.insert(idxNum).inserted
                    {
                        parsedIndexes.append(idxNum)
                    }
                }
                parsedIndexes.sort(by: >)
                candidateIndexes = parsedIndexes.prefix(maxProposals).map(String.init)
            } catch {
                // Bounded descending PDA scan when both endpoints disallow getProgramAccounts.
                let scanCount = min(UInt64(maxProposals), min(highestIndex, 4))
                if scanCount > 0 {
                    candidateIndexes = (0..<scanCount).map { String(highestIndex - $0) }
                }
            }
        }

        var proposals: [ProposalView] = []
        if !candidateIndexes.isEmpty {
            var pdaTuples: [(index: String, propPda: String, txPda: String)] = []
            var addresses: [String] = []
            for idx in candidateIndexes {
                let propPda = try SquadsPda.proposal(multisig: multisig, index: idx, programId: programId).address
                let txPda = try SquadsPda.transaction(multisig: multisig, index: idx, programId: programId).address
                pdaTuples.append((idx, propPda, txPda))
                addresses.append(propPda)
                addresses.append(txPda)
            }
            let verifiedBatch = try await readVerifiedAccounts(addresses)
            let digestByAddress = Dictionary(uniqueKeysWithValues: verifiedBatch.read.accounts.map { ($0.address, $0) })
            let msDigest = head.read.accounts.first { $0.address == multisig }

            for (i, tuple) in pdaTuples.enumerated() {
                let propInfo = verifiedBatch.accounts[2 * i]
                let txInfo = verifiedBatch.accounts[2 * i + 1]
                guard let propInfo, let txInfo else { continue }
                if let view = try? await decodeVerifiedProposalView(
                    multisig: multisig,
                    index: tuple.index,
                    propPda: tuple.propPda,
                    txPda: tuple.txPda,
                    decodedMultisig: decodedMultisig,
                    snapshot: snapshot,
                    propInfo: propInfo,
                    txInfo: txInfo,
                    baseDigests: [msDigest, digestByAddress[tuple.propPda], digestByAddress[tuple.txPda]].compactMap { $0 },
                    endpoints: verifiedBatch.read.endpoints
                ) {
                    proposals.append(view)
                }
            }
        }

        let solBalance = ValuedBalance(
            holder: try ValuedBalanceHolder("vault"),
            vaultIndex: 0,
            owner: try Address(vault0.address),
            asset: AssetRef(mint: try AssetMint("SOL"), symbol: "SOL", decimals: 9),
            amount: try U64(vault0Lamports)
        )
        let pendingCount = Int64(proposals.filter { $0.status == .active || $0.status == .approved }.count)
        let overview = SquadronOverview(
            snapshot: snapshot,
            balances: [solBalance],
            navUsd: try Exact("0"),
            liquidReservesUsd: try Exact("0"),
            exposure: [],
            pendingCount: pendingCount,
            observedAt: nowProvider()
        )

        return VerifiedSquadronHomeRead(
            snapshot: snapshot,
            overview: overview,
            proposals: proposals,
            listingEndpoint: listingEndpoint,
            vault0Lamports: vault0Lamports,
            chainNowMs: chainNowMs
        )
    }

    // MARK: - Indexed Method Routing

    private func listProgramAccountsWithRouting(
        programId: String,
        filters: [ProgramAccountFilter],
        commitment: Commitment
    ) async throws -> (endpoint: String, rows: [RpcAccountInfo]) {
        do {
            let rows = try await dualRpc.getProgramAccounts(programId, filters: filters, commitment: commitment)
            return (primaryEndpoint, rows)
        } catch let firstError {
            guard Self.shouldRouteIndexedToSecondary(firstError) else {
                throw firstError
            }
            let rows = try await secondaryOnlyRpc.getProgramAccounts(programId, filters: filters, commitment: commitment)
            return (secondaryEndpoint, rows)
        }
    }

    private static func shouldRouteIndexedToSecondary(_ error: Error) -> Bool {
        guard let rpcErr = error as? RpcError else { return false }
        switch rpcErr {
        case .httpStatus(let code):
            return code == 403 || code == 405 || code == 413 || code == 429 || code == 501
        case .rpcResponse(let code, _):
            return code == -32601 || code == -32602 || code == -32029 || code == 403 || code == 429
        default:
            return false
        }
    }

    // MARK: - Verified Proposal Decoding

    private func decodeVerifiedProposalView(
        multisig: String,
        index: String,
        propPda: String,
        txPda: String,
        decodedMultisig: MultisigAccount,
        snapshot: SquadronSnapshot,
        propInfo: RpcAccountInfo,
        txInfo: RpcAccountInfo,
        baseDigests: [VerifiedAccountDigest],
        endpoints: [String]
    ) async throws -> ProposalView {
        let decodedProposal = try SquadsAccounts.decodeVerifiedProposal(
            propInfo,
            multisig: multisig,
            index: index,
            programId: programId
        )
        let storedAccount = try SquadsAccounts.decode(txInfo, programId: programId)
        let (status, statusAtSec) = Self.mapStatus(decodedProposal.status)
        let isFinished = status == .executed || status == .rejected || status == .cancelled
        let stale: Bool = {
            guard !isFinished, let i = UInt64(index), let staleIdx = UInt64(decodedMultisig.staleTransactionIndex) else {
                return false
            }
            return i <= staleIdx
        }()
        let statusAtMs = statusAtSec * 1000
        let executableAtMs: Int64? = status == .approved ? (statusAtMs + Int64(decodedMultisig.timeLock) * 1000) : nil
        let votersCount = decodedMultisig.members.filter(\.permissions.canVote).count
        let rejectCutoff = Int64(max(1, votersCount - Int(decodedMultisig.threshold) + 1))

        var allDigests = baseDigests
        let kind: ProposalViewKind
        let creator: String
        let vaultIndex: Int64?
        let actions: [DecodedAction]
        let flags: [RiskFlag]
        var memo: String? = nil

        switch storedAccount {
        case .vaultTransaction:
            let decodedVt = try SquadsAccounts.decodeVerifiedVaultTransaction(
                txInfo,
                multisig: multisig,
                index: index,
                programId: programId
            )
            var lookupTables: [LookupTableAccount] = []
            let lutKeys = decodedVt.message.addressTableLookups.map(\.accountKey)
            if !lutKeys.isEmpty {
                var seen = Set<String>()
                let uniqueLuts = lutKeys.filter { seen.insert($0).inserted }
                let lutVerified = try await readVerifiedAccounts(uniqueLuts)
                allDigests.append(contentsOf: lutVerified.read.accounts)
                for (i, acc) in lutVerified.accounts.enumerated() {
                    guard let acc else {
                        throw RpcError.protocolViolation("Referenced lookup table missing: \(uniqueLuts[i])")
                    }
                    lookupTables.append(try LookupTables.decode(acc))
                }
            }
            let decoded = try StoredMessages.decode(
                decodedVt.message,
                lookupTables: lookupTables,
                context: DecodeContext(),
                registry: createDecoderRegistry()
            )
            kind = .vault
            creator = decodedVt.creator
            vaultIndex = Int64(decodedVt.vaultIndex)
            actions = decoded.actions
            flags = decoded.flags
            for act in decoded.actions {
                if case .memo(let m) = act {
                    memo = m.detail
                    break
                }
            }

        case .configTransaction(let configTx):
            let decodedConfig = try ConfigDecoder.decodeConfigTransaction(
                accountAddress: try Address(txPda),
                account: configTx,
                snapshot: snapshot,
                context: ConfigContext(),
                programId: programId
            )
            kind = .config
            creator = configTx.creator
            vaultIndex = nil
            actions = decodedConfig.actions.map { .config($0) }
            flags = decodedConfig.flags

        default:
            kind = .batch
            creator = multisig
            vaultIndex = nil
            actions = []
            flags = [
                RiskFlag(
                    code: .UNKNOWN_PROGRAM,
                    severity: .danger,
                    enforcement: .advisory,
                    evidence: ["kind": "batch"]
                )
            ]
        }

        let receiptItems = try allDigests.map {
            VerifiedReadAccountsItem(address: try Address($0.address), dataHash: $0.dataHash, slot: Int64($0.slot))
        }
        return ProposalView(
            multisig: try Address(multisig),
            index: try U64(index),
            kind: kind,
            status: status,
            stale: stale,
            statusAt: statusAtMs,
            executableAt: executableAtMs,
            threshold: Int64(decodedMultisig.threshold),
            rejectCutoff: rejectCutoff,
            approved: try decodedProposal.approved.map { try Address($0) },
            rejected: try decodedProposal.rejected.map { try Address($0) },
            cancelled: try decodedProposal.cancelled.map { try Address($0) },
            creator: try Address(creator),
            vaultIndex: vaultIndex,
            memo: memo,
            actions: actions,
            flags: flags,
            simulation: nil,
            executeCheck: nil,
            read: VerifiedRead(accounts: receiptItems, endpoints: endpoints, match: true),
            pdas: ProposalViewPdas(transaction: try Address(txPda), proposal: try Address(propPda)),
            innerMessageB64: nil
        )
    }

    private static func makeSnapshot(
        multisigAddress: String,
        account: MultisigAccount,
        vault0Address: String,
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
            vaults: [SquadronSnapshotVaultsItem(index: 0, address: try Address(vault0Address))],
            spendingLimits: [],
            slot: Int64(slot)
        )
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

    private static func parseClockAccount(_ account: RpcAccountInfo?) -> (slot: UInt64, unixTimestamp: Int64)? {
        guard let account,
              account.address == ApproverFlow.clockSysvarAddress,
              account.owner == ApproverFlow.sysvarProgramId,
              !account.executable,
              let raw = try? account.decodedData(),
              raw.count == 40
        else {
            return nil
        }
        let bytes = [UInt8](raw)
        let slot = readU64LE(bytes, offset: 0)
        let ts = readI64LE(bytes, offset: 32)
        return (slot, ts)
    }

    private static func readU64LE(_ bytes: [UInt8], offset: Int) -> UInt64 {
        var bits: UInt64 = 0
        for i in 0..<8 {
            bits |= UInt64(bytes[offset + i]) << UInt64(i * 8)
        }
        return bits
    }

    private static func readI64LE(_ bytes: [UInt8], offset: Int) -> Int64 {
        var bits: UInt64 = 0
        for i in 0..<8 {
            bits |= UInt64(bytes[offset + i]) << UInt64(i * 8)
        }
        return Int64(bitPattern: bits)
    }
}
