import Foundation

public struct SquadronCreationCosts: Equatable, Sendable {
    public let creationFee: UInt64
    public let accountRent: UInt64
    public let networkFee: UInt64
    public let walletReserve: UInt64
    public let balance: UInt64
    public let total: UInt64
    public var remaining: UInt64 { balance - total }

    init(fee: UInt64, rent: UInt64, network: UInt64, reserve: UInt64, balance: UInt64) throws {
        guard rent > 0, network > 0, reserve > 0 else { throw SquadronCreationError.config }
        let (sum, o1) = fee.addingReportingOverflow(rent)
        let (total, o2) = sum.addingReportingOverflow(network)
        let (required, o3) = total.addingReportingOverflow(reserve)
        guard !o1, !o2, !o3 else { throw SquadronCreationError.config }
        guard required <= balance else { throw SquadronCreationError.insufficient(missingLamports: required - balance) }
        creationFee = fee
        accountRent = rent
        networkFee = network
        walletReserve = reserve
        self.balance = balance
        self.total = total
    }
}

public struct ReviewedSquadronCreation: Equatable, Sendable {
    public let request: SquadronCreationRequest
    public let treasury: String
    public let costs: SquadronCreationCosts
    public let blockhash: VerifiedBlockhash
    public let transaction: UnsignedTransaction
    public let proof: SquadronCreationProof
    let config: ProgramConfigAccount

    /// Require a canonical two-slot response and preserve the create signature
    /// byte for byte. The wallet supplies only the first slot.
    public func verifyWalletResponse(_ signedB64: String, reported: String) throws {
        let unsigned = try ByteCodec.decodeCanonicalBase64(transaction.wireB64)
        let signed = try ByteCodec.decodeCanonicalBase64(signedB64)
        guard signed.count == unsigned.count, signed.first == 2, signed.dropFirst(65) == unsigned.dropFirst(65),
              try proof.verifies(wire: signed, signature: reported) else { throw SquadronCreationError.signature }
    }
}

public struct SquadronCreationComposer: Sendable {
    public let rpc: SolanaRpcClient

    public init(rpc: SolanaRpcClient) { self.rpc = rpc }

    public func prepare(_ request: SquadronCreationRequest) async throws -> ReviewedSquadronCreation {
        try await rpc.verifyMainnet()
        let address = try SquadsPda.programConfig().address
        async let block = rpc.readVerifiedLatestBlockhash(commitment: .confirmed)
        let configRead = try await rpc.readVerified([address], commitment: .confirmed)
        guard let account = configRead.accounts[0] else { throw SquadronCreationError.config }
        let config = try Self.config(account)
        let hash = try await block
        try Task.checkCancellation()
        let built = try SquadronCreationBuilder.prepare(request, treasury: config.treasury, blockhash: hash.blockhash)
        return try await review(
            built.builder, transaction: built.transaction, hash: hash, expected: config, minSlot: account.slot
        )
    }

    /// Rebuild and verify the original bytes. Never replace an expired blockhash
    /// or generate a new create key in response to a hold or wallet callback.
    public func revalidate(_ original: ReviewedSquadronCreation) async throws {
        let hash = original.blockhash
        guard let secondary = rpc.verificationEndpoint, hash.endpoints == [rpc.endpoint, secondary]
        else { throw SquadronCreationError.changed }
        let builder = try SquadronCreationBuilder(
            original.request, treasury: original.treasury, createKey: original.proof.createKey
        )
        try builder.validate(original.transaction, blockhash: hash.blockhash)
        let current = try await review(
            builder, transaction: original.transaction, hash: hash, expected: original.config, minSlot: original.proof.slot
        )
        guard current.costs == original.costs, current.proof.accountDigest == original.proof.accountDigest,
              current.proof.multisig == original.proof.multisig, current.proof.vault == original.proof.vault,
              current.proof.messageDigest == original.proof.messageDigest else { throw SquadronCreationError.changed }
    }

    private static func config(_ account: RpcAccountInfo) throws -> ProgramConfigAccount {
        let data = try account.decodedData()
        guard !account.executable, data.count == 144, account.address == (try SquadsPda.programConfig().address),
              case .programConfig(let result) = try SquadsAccounts.decode(
                owner: account.owner, data: data, expectedType: .programConfig, strictLength: true, verifyRoundTrip: true
              ),
              result.authority != SquadsPda.systemProgramId, result.treasury != SquadsPda.systemProgramId,
              let fee = UInt64(result.multisigCreationFee), String(fee) == result.multisigCreationFee
        else { throw SquadronCreationError.config }
        return result
    }

    private func review(
        _ builder: SquadronCreationBuilder, transaction: UnsignedTransaction, hash: VerifiedBlockhash,
        expected: ProgramConfigAccount, minSlot: UInt64
    ) async throws -> ReviewedSquadronCreation {
        try Task.checkCancellation()
        let request = builder.request
        let keys = [
            try SquadsPda.programConfig().address, request.creator, builder.multisig, builder.vault, builder.treasury
        ]
        let lower = max(minSlot, max(hash.primarySlot, hash.secondarySlot))
        let read = try await rpc.readVerified(keys, commitment: .confirmed, minContextSlot: lower)
        let rows = read.accounts
        guard let program = rows[0], try Self.config(program) == expected,
              let charge = UInt64(expected.multisigCreationFee), rows[4]?.executable != true
        else { throw SquadronCreationError.changed }
        guard rows[2] == nil, rows[3] == nil else { throw SquadronCreationError.occupied }
        guard VaultTransferPlanner.system(rows[1]) else { throw SquadronCreationError.wallet }
        let balance = try VaultTransferPlanner.lamports(rows[1])
        let slot = program.slot
        async let network = rpc.verifiedFee(for: transaction, minContextSlot: slot)
        async let rent = rpc.verifiedRent(byteCount: request.allocation)
        async let reserve = rpc.verifiedRent(byteCount: 0)
        let costs = try await SquadronCreationCosts(
            fee: charge, rent: rent, network: network, reserve: reserve, balance: balance
        )
        let accounts = [request.creator, builder.multisig, builder.treasury]
        let pair = try await rpc.simulatePair(transaction: transaction, accounts: accounts, minContextSlot: slot)
        let data = try verifyEffects(pair, builder: builder, costs: costs, previousTreasury: rows[4])
        try await VaultProposalComposer(rpc: rpc).verifyExpiry(hash)
        let proof = SquadronCreationProof(
            creator: request.creator, createKey: builder.createKey, multisig: builder.multisig, vault: builder.vault,
            accountDigest: ByteCodec.sha256Hex(data), messageDigest: ByteCodec.sha256Hex(try ByteCodec.hexDecode(transaction.messageHex)),
            lastValidBlockHeight: hash.lastValidBlockHeight, slot: max(pair.0.slot, pair.1.slot)
        )
        return ReviewedSquadronCreation(
            request: request, treasury: builder.treasury, costs: costs, blockhash: hash,
            transaction: transaction, proof: proof, config: expected
        )
    }

    private func verifyEffects(
        _ pair: (RpcSimulationResult, RpcSimulationResult), builder: SquadronCreationBuilder,
        costs: SquadronCreationCosts, previousTreasury: RpcAccountInfo?
    ) throws -> Data {
        let request = builder.request
        guard let first = pair.0.accounts, let second = pair.1.accounts, first.count == 3, second.count == 3,
              zip(first, second).allSatisfy({ rpc.sameAccount($0.0, $0.1) }),
              let wallet = first[0], let created = first[1], wallet.address == request.creator,
              VaultTransferPlanner.system(wallet), wallet.lamports == String(costs.remaining),
              created.address == builder.multisig, !created.executable, created.lamports == String(costs.accountRent)
        else { throw SquadronCreationError.simulation }
        let (treasuryBalance, overflow) = try VaultTransferPlanner.lamports(previousTreasury)
            .addingReportingOverflow(costs.creationFee)
        if let treasury = first[2] {
            guard !overflow, treasury.address == builder.treasury, !treasury.executable,
                  treasury.lamports == String(treasuryBalance),
                  treasury.owner == (previousTreasury?.owner ?? SquadsPda.systemProgramId),
                  treasury.dataB64 == (previousTreasury?.dataB64 ?? "") else { throw SquadronCreationError.simulation }
        } else if previousTreasury != nil || costs.creationFee != 0 {
            throw SquadronCreationError.simulation
        }
        let squad = try SquadsAccounts.decodeVerifiedMultisig(created)
        let data = try created.decodedData()
        guard squad.createKey == builder.createKey, squad.configAuthority == SquadsPda.systemProgramId,
              squad.members == (try request.sortedMembers()), squad.threshold == request.threshold,
              squad.timeLock == request.timeLock, squad.transactionIndex == "0", squad.staleTransactionIndex == "0",
              squad.rentCollector == (request.returnRentToVault ? builder.vault : nil),
              data.count == request.allocation, request.returnRentToVault || data.suffix(32).allSatisfy({ $0 == 0 })
        else { throw SquadronCreationError.simulation }
        return data
    }
}
