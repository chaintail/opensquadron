import Foundation

/// Verified on-chain proposal bundle produced by the two-endpoint signing-path read.
public struct VerifiedProposalState: Sendable, Equatable {
    public let multisigAddress: String
    public let transactionIndex: String
    public let transactionPda: String
    public let proposalPda: String
    public let multisig: MultisigAccount
    public let proposal: ProposalAccount
    public let vaultTransaction: VaultTransactionAccount
    public let vaultTransactionData: Data
    public let lookupTables: [LookupTableAccount]
    public let resolvedInstructions: [ResolvedInstruction]
    public let accountRead: RpcVerifiedRead
    public let lookupTableRead: RpcVerifiedRead?

    public init(
        multisigAddress: String,
        transactionIndex: String,
        transactionPda: String,
        proposalPda: String,
        multisig: MultisigAccount,
        proposal: ProposalAccount,
        vaultTransaction: VaultTransactionAccount,
        vaultTransactionData: Data,
        lookupTables: [LookupTableAccount],
        resolvedInstructions: [ResolvedInstruction],
        accountRead: RpcVerifiedRead,
        lookupTableRead: RpcVerifiedRead?
    ) {
        self.multisigAddress = multisigAddress
        self.transactionIndex = transactionIndex
        self.transactionPda = transactionPda
        self.proposalPda = proposalPda
        self.multisig = multisig
        self.proposal = proposal
        self.vaultTransaction = vaultTransaction
        self.vaultTransactionData = vaultTransactionData
        self.lookupTables = lookupTables
        self.resolvedInstructions = resolvedInstructions
        self.accountRead = accountRead
        self.lookupTableRead = lookupTableRead
    }
}

/// Device-side signing-path coordinator enforcing the five signing checks in order:
/// 1. Two-endpoint verified read of Multisig, Proposal, VaultTransaction and lookup tables.
/// 2. Local PDA re-derivation and identity checks.
/// 3. Local inner-message decompilation.
/// 4. Local transaction construction with only allowed instructions.
/// 5. Real `vault_transaction_execute` simulation gating execute.
public enum ApproverFlow {
    public static let clockSysvarAddress = "SysvarC1ock11111111111111111111111111111111"
    public static let sysvarProgramId = "Sysvar1111111111111111111111111111111111111"

    public static func loadVerifiedProposal(
        rpc: SolanaRpcClient,
        multisig: String,
        transactionIndex: String,
        commitment: Commitment = .confirmed,
        programId: String = SquadsPda.programId,
        core: EmbeddedCore? = nil
    ) async throws -> VerifiedProposalState {
        let txPda = try SquadsPda.transaction(multisig: multisig, index: transactionIndex, programId: programId, core: core)
        let propPda = try SquadsPda.proposal(multisig: multisig, index: transactionIndex, programId: programId, core: core)

        let verifiedAccounts = try await rpc.readVerified(
            [multisig, propPda.address, txPda.address],
            commitment: commitment
        )
        guard let msInfo = verifiedAccounts.accounts[0],
              let propInfo = verifiedAccounts.accounts[1],
              let vtInfo = verifiedAccounts.accounts[2]
        else {
            throw AccountDecodeError.malformedData("One or more required Squads accounts do not exist on chain")
        }

        let decodedMultisig = try SquadsAccounts.decodeVerifiedMultisig(msInfo, programId: programId, core: core)
        let decodedProposal = try SquadsAccounts.decodeVerifiedProposal(
            propInfo,
            multisig: multisig,
            index: transactionIndex,
            programId: programId,
            core: core
        )
        let decodedVt = try SquadsAccounts.decodeVerifiedVaultTransaction(
            vtInfo,
            multisig: multisig,
            index: transactionIndex,
            programId: programId,
            core: core
        )
        let vtData = try vtInfo.decodedData()

        let lutAddresses = decodedVt.message.addressTableLookups.map(\.accountKey)
        var lookupTables: [LookupTableAccount] = []
        var lookupRead: RpcVerifiedRead? = nil
        if !lutAddresses.isEmpty {
            var seenLuts = Set<String>()
            let uniqueLutAddresses = lutAddresses.filter { seenLuts.insert($0).inserted }
            let verifiedLuts = try await rpc.readVerified(uniqueLutAddresses, commitment: commitment)
            lookupRead = verifiedLuts.read
            for (i, account) in verifiedLuts.accounts.enumerated() {
                guard let account else {
                    throw RpcError.protocolViolation("Referenced lookup table missing: \(uniqueLutAddresses[i])")
                }
                lookupTables.append(try LookupTables.decode(account))
            }
        }

        let resolved = try StoredMessageCodec.decompile(decodedVt.message, lookupTables: lookupTables, core: core)

        return VerifiedProposalState(
            multisigAddress: multisig,
            transactionIndex: transactionIndex,
            transactionPda: txPda.address,
            proposalPda: propPda.address,
            multisig: decodedMultisig,
            proposal: decodedProposal,
            vaultTransaction: decodedVt,
            vaultTransactionData: vtData,
            lookupTables: lookupTables,
            resolvedInstructions: resolved,
            accountRead: verifiedAccounts.read,
            lookupTableRead: lookupRead
        )
    }

    public static func buildVote(
        state: VerifiedProposalState,
        member: String,
        vote: ProposalVote,
        blockhash: String,
        memo: String? = nil,
        computeBudget: ComputeBudgetOptions = ComputeBudgetOptions(),
        programId: String = SquadsPda.programId,
        core: EmbeddedCore? = nil
    ) throws -> UnsignedTransaction {
        try VoteTransactionBuilder.build(
            multisig: state.multisigAddress,
            transactionIndex: state.transactionIndex,
            member: member,
            vote: vote,
            blockhash: blockhash,
            memo: memo,
            computeBudget: computeBudget,
            programId: programId,
            core: core
        )
    }

    /// Checks approval threshold, time lock against the verified Clock sysvar, builds the v0 execute
    /// transaction locally, and runs the real execute simulation before returning unsigned bytes.
    public static func buildAndSimulateExecute(
        rpc: SolanaRpcClient,
        state: VerifiedProposalState,
        member: String,
        blockhash: String,
        computeBudget: ComputeBudgetOptions = ComputeBudgetOptions(),
        prelude: [TransactionInstruction] = [],
        commitment: Commitment = .confirmed,
        programId: String = SquadsPda.programId,
        core: EmbeddedCore? = nil
    ) async throws -> (transaction: UnsignedTransaction, simulation: RpcSimulationResult) {
        guard case .approved(let approvedTsString) = state.proposal.status,
              let approvedTimestamp = Int64(approvedTsString)
        else {
            throw TransactionBuildError.proposalNotExecutable("Proposal status is not Approved")
        }
        guard state.proposal.approved.count >= Int(state.multisig.threshold) else {
            throw TransactionBuildError.proposalNotExecutable("Proposal has not met approval threshold")
        }

        if state.multisig.timeLock > 0 {
            let (releaseTimestamp, overflow) = approvedTimestamp.addingReportingOverflow(Int64(state.multisig.timeLock))
            guard !overflow else {
                throw TransactionBuildError.proposalNotExecutable("Time-lock release timestamp overflow")
            }
            let verifiedClock = try await rpc.readVerified([clockSysvarAddress], commitment: commitment)
            guard let clockAccount = verifiedClock.accounts[0],
                  clockAccount.owner == sysvarProgramId,
                  !clockAccount.executable
            else {
                throw RpcError.protocolViolation("Invalid verified Clock sysvar account")
            }
            let clockBytes = [UInt8](try clockAccount.decodedData())
            guard clockBytes.count == 40 else {
                throw RpcError.protocolViolation("Invalid verified Clock sysvar length")
            }
            let unixTimestamp = readI64LE(clockBytes, offset: 32)
            guard unixTimestamp >= releaseTimestamp else {
                throw TransactionBuildError.timeLockNotReleased(releaseTimestamp: releaseTimestamp)
            }
        }

        let tx = try ExecuteTransactionBuilder.build(
            multisig: state.multisigAddress,
            transactionIndex: state.transactionIndex,
            member: member,
            blockhash: blockhash,
            vaultTransactionData: state.vaultTransactionData,
            lookupTables: state.lookupTables,
            computeBudget: computeBudget,
            prelude: prelude,
            programId: programId,
            core: core
        )

        let simulation = try await rpc.simulate(
            txB64: tx.wireB64,
            options: SimulateOptions(sigVerify: false, replaceRecentBlockhash: false, commitment: commitment)
        )
        if let err = simulation.err {
            throw TransactionBuildError.simulationFailed(err)
        }
        return (tx, simulation)
    }

    private static func readI64LE(_ bytes: [UInt8], offset: Int) -> Int64 {
        var bits: UInt64 = 0
        for i in 0..<8 {
            bits |= UInt64(bytes[offset + i]) << UInt64(i * 8)
        }
        return Int64(bitPattern: bits)
    }
}
