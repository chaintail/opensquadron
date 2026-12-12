import Foundation

/// Simulated changes to accounts writable by the inner vault instructions.
public struct VaultAccountChange: Sendable, Equatable {
    public let address: String
    public let before: RpcAccountInfo?
    public let after: RpcAccountInfo?
}

/// Read-only result. The app can review and sign this exact transaction but cannot
/// manufacture a review or substitute the transaction without running verification.
public struct ReviewedVaultProposal: Sendable, Equatable {
    public let built: BuiltVaultProposal
    public let transfer: VerifiedVaultTransfer?
    public let blockhash: VerifiedBlockhash
    public let threshold: UInt16
    public let timeLock: UInt32
    public let feeLamports: UInt64
    public let transactionRentLamports: UInt64
    public let proposalRentLamports: UInt64
    public let creatorLamports: UInt64
    public let changes: [VaultAccountChange]
    public let slot: UInt64
    let before: [String: RpcAccountInfo]

    public var walletCostLamports: UInt64 { feeLamports + transactionRentLamports + proposalRentLamports }
    public var transaction: UnsignedTransaction { built.transaction }
}

/// Composes an active proposal only. No wallet, broadcast, vote or execution lives here.
public struct VaultProposalComposer: Sendable {
    private let rpc: SolanaRpcClient

    public init(rpc: SolanaRpcClient) { self.rpc = rpc }

    /// Use this verified balance for the form's precision, maximum and account selection.
    public func balance(multisig: String, vaultIndex: UInt8, mint: String) async throws -> VaultTransferBalance {
        let vault = try SquadsPda.vault(multisig: multisig, index: vaultIndex).address
        var keys = [multisig, vault]
        if mint != "SOL" {
            keys.append(mint)
            for program in VaultTransferPlanner.programs {
                keys.append(try VaultTransferPlanner.associated(owner: vault, mint: mint, program: program))
            }
        }
        async let rent = rpc.verifiedRent(byteCount: 0)
        let result = try await rpc.readVerified(keys, commitment: .confirmed)
        guard let account = result.accounts[0] else { throw VaultProposalError.vault }
        _ = try SquadsAccounts.decodeVerifiedMultisig(account)
        return try await VaultTransferPlanner.balance(
            multisig: multisig, index: vaultIndex, mint: mint, accounts: indexed(result.accounts), reserve: rent
        )
    }

    public func prepareTransfer(_ input: VaultTransferRequest) async throws -> ReviewedVaultProposal {
        try await prepareTransfer(input, imported: nil)
    }

    /// Reconstruct simple imported transfers from verified accounts. Refuse any difference
    /// in the stored vault message, and never turn mixed actions into a Send.
    public func prepare(_ request: VaultProposalRequest) async throws -> ReviewedVaultProposal {
        let vault = try SquadsPda.vault(multisig: request.multisig, index: request.vaultIndex).address
        guard (1...32).contains(request.instructions.count),
              request.instructions.allSatisfy({ $0.dataHex.utf8.count <= 2_464 && $0.accounts.count <= 64 })
        else { throw VaultProposalError.simulation }
        let actions = try createDecoderRegistry().decodeResolved(
            request.instructions, context: DecodeContext(vault: vault, requireVerifiedPortfolioOwners: true)
        ).actions
        if let last = actions.last, case .transfer(let payment) = last {
            let asset = try await balance(
                multisig: request.multisig, vaultIndex: request.vaultIndex, mint: payment.asset.mint.value
            )
            var owner = payment.to.value
            if asset.tokenProgram != nil {
                if request.instructions.count == 2, let first = request.instructions.first,
                   first.programId == DecodePrograms.associatedToken, first.accounts.count == 6 {
                    owner = first.accounts[2].pubkey
                } else {
                    let result = try await rpc.readVerified([owner], commitment: .confirmed)
                    guard let account = result.accounts[0], account.owner == asset.tokenProgram,
                          let bytes = try? account.decodedData(), bytes.count >= 165
                    else { throw VaultProposalError.importedTransfer }
                    owner = Base58.encode(bytes[32..<64])
                }
            }
            let input = VaultTransferRequest(
                balance: asset, creator: request.creator, recipient: owner, amount: payment.amount.value, memo: request.memo
            )
            return try await prepareTransfer(input, imported: request)
        }
        guard !actions.isEmpty, actions.allSatisfy({ action in
            switch action {
            case .swap, .perpOpen, .perpClose, .perpCollateral, .perpAccount, .memo: return true
            default: return false
            }
        }), !request.instructions.flatMap(\.accounts).contains(where: { $0.pubkey == request.creator })
        else { throw VaultProposalError.importedTransfer }
        let index = try await nextIndex(multisig: request.multisig, creator: request.creator)
        let hash = try await rpc.readVerifiedLatestBlockhash(commitment: .confirmed)
        let built = try VaultProposalBuilder.build(request, transactionIndex: index, blockhash: hash.blockhash)
        return try await review(built, hash: hash, input: nil, previous: nil)
    }

    /// Call after the hold and again after sign-only handoff, before broadcasting.
    /// No blockhash replacement, automatic rebuild, retry or approval is allowed.
    public func revalidate(_ review: ReviewedVaultProposal) async throws {
        try Task.checkCancellation()
        let hash = review.blockhash
        guard let second = rpc.verificationEndpoint, [rpc.endpoint, second] == hash.endpoints else {
            throw VaultProposalError.changed
        }
        let built = try VaultProposalBuilder.build(
            review.built.request, transactionIndex: review.built.transactionIndex, blockhash: hash.blockhash
        )
        guard built == review.built else { throw VaultProposalError.changed }
        let fresh = try await self.review(built, hash: hash, input: review.transfer?.request, previous: review)
        guard fresh.feeLamports == review.feeLamports, fresh.transactionRentLamports == review.transactionRentLamports,
              fresh.proposalRentLamports == review.proposalRentLamports, fresh.transfer == review.transfer,
              fresh.changes.count == review.changes.count
        else { throw VaultProposalError.changed }
        for (old, new) in zip(review.changes, fresh.changes) {
            guard old.address == new.address, rpc.sameAccount(old.after, new.after) else {
                throw VaultProposalError.changed
            }
        }
        try Task.checkCancellation()
    }

    private func prepareTransfer(
        _ input: VaultTransferRequest, imported: VaultProposalRequest?
    ) async throws -> ReviewedVaultProposal {
        let asset = input.balance
        _ = try VaultTransferAmount.parse(input.amount, decimals: asset.decimals)
        try Base58.decodePublicKey(input.recipient)
        var keys = [asset.multisig, asset.vault, input.recipient]
        if let program = asset.tokenProgram {
            keys += [asset.mint, asset.source,
                     try VaultTransferPlanner.associated(owner: input.recipient, mint: asset.mint, program: program)]
        }
        let result = try await rpc.readVerified(Array(Set(keys)).sorted(), commitment: .confirmed)
        let accounts = indexed(result.accounts)
        let index = try nextIndex(account: accounts[asset.multisig], creator: input.creator)
        let (request, _) = try VaultTransferPlanner.plan(input, accounts: accounts, reserve: asset.reserveLamports)
        let hash = try await rpc.readVerifiedLatestBlockhash(commitment: .confirmed)
        let built = try VaultProposalBuilder.build(request, transactionIndex: index, blockhash: hash.blockhash)
        if let imported {
            let original = try VaultProposalBuilder.build(imported, transactionIndex: index, blockhash: hash.blockhash)
            guard original.transaction == built.transaction else { throw VaultProposalError.importedTransfer }
        }
        return try await review(built, hash: hash, input: input, previous: nil)
    }

    private func indexed(_ accounts: [RpcAccountInfo?]) -> [String: RpcAccountInfo] {
        var result: [String: RpcAccountInfo] = [:]
        for account in accounts.compactMap({ $0 }) { result[account.address] = account }
        return result
    }

    private func nextIndex(multisig: String, creator: String) async throws -> String {
        let result = try await rpc.readVerified([multisig], commitment: .confirmed)
        return try nextIndex(account: result.accounts[0], creator: creator)
    }

    private func nextIndex(account: RpcAccountInfo?, creator: String) throws -> String {
        guard let account else { throw VaultProposalError.vault }
        let squad = try SquadsAccounts.decodeVerifiedMultisig(account)
        guard squad.members.contains(where: { $0.key == creator && $0.permissions.canInitiate }),
              try SquadsPda.isOnCurve(address: creator) else { throw VaultProposalError.member }
        guard let index = UInt64(squad.transactionIndex), index < UInt64.max else { throw VaultProposalError.changed }
        return String(index + 1)
    }

    private func review(
        _ built: BuiltVaultProposal, hash: VerifiedBlockhash, input: VaultTransferRequest?, previous: ReviewedVaultProposal?
    ) async throws -> ReviewedVaultProposal {
        try Task.checkCancellation()
        let request = built.request
        let creator = request.creator
        let outerKeys = [creator, built.transactionAddress, built.proposalAddress, request.multisig]
        var keys = Set(outerKeys + [built.vault] + request.instructions.flatMap(\.accounts).map(\.pubkey))
        if let input { keys.insert(input.recipient) }
        let minimum = max(previous?.slot ?? 0, max(hash.primarySlot, hash.secondarySlot))
        let result = try await rpc.readVerified(keys.sorted(), commitment: .confirmed, minContextSlot: minimum)
        let before = indexed(result.accounts)
        guard let squad = before[request.multisig], let wallet = before[creator], VaultTransferPlanner.system(wallet),
              try nextIndex(account: squad, creator: creator) == built.transactionIndex,
              before[built.transactionAddress] == nil, before[built.proposalAddress] == nil,
              result.read.endpoints == hash.endpoints
        else { throw VaultProposalError.changed }
        guard VaultTransferPlanner.system(before[built.vault]) else { throw VaultProposalError.vault }
        if let previous {
            for key in keys where key != input?.balance.mint {
                guard rpc.sameAccount(previous.before[key], before[key]) else { throw VaultProposalError.changed }
            }
        }
        let multisig = try SquadsAccounts.decodeVerifiedMultisig(squad)
        let slot = squad.slot
        async let reserve = rpc.verifiedRent(byteCount: 0)
        async let fee = rpc.verifiedFee(for: built.transaction, minContextSlot: slot)
        async let outer = rpc.simulatePair(transaction: built.transaction, accounts: outerKeys, minContextSlot: slot)
        let writable = Set(request.instructions.flatMap(\.accounts).filter(\.isWritable).map(\.pubkey) + [built.vault])
        let innerKeys = writable.sorted()
        async let inner = rpc.simulatePair(transaction: built.simulation, accounts: innerKeys, minContextSlot: slot)
        let (rent, networkFee, creation, effects) = try await (reserve, fee, outer, inner)
        try Task.checkCancellation()
        let rents = try await verifyCreation(
            address: request.multisig, index: built.transactionIndex, multisig: multisig,
            wallet: wallet, fee: networkFee, reserve: rent, pair: creation
        ) { tx in
            let stored = try SquadsAccounts.decodeVerifiedVaultTransaction(
                tx, multisig: request.multisig, index: built.transactionIndex
            )
            guard stored.creator == wallet.address, stored.vaultIndex == request.vaultIndex,
                  stored.ephemeralSignerBumps.isEmpty, stored.message == built.message
            else { throw VaultProposalError.simulation }
        }
        guard let a = effects.0.accounts, let b = effects.1.accounts,
              a.count == innerKeys.count, b.count == a.count else { throw VaultProposalError.simulation }
        let changes = try innerKeys.enumerated().map { i, key -> VaultAccountChange in
            guard rpc.sameAccount(a[i], b[i]) else { throw VaultProposalError.simulation }
            return VaultAccountChange(address: key, before: before[key], after: a[i])
        }
        var transfer: VerifiedVaultTransfer?
        if let input {
            let (plan, details) = try VaultTransferPlanner.plan(input, accounts: before, reserve: rent)
            guard plan == request else { throw VaultProposalError.changed }
            transfer = try await verifyTransfer(
                details, built: built, before: before, after: indexed(a), slot: slot
            )
        }
        try await verifyExpiry(hash)
        return ReviewedVaultProposal(
            built: built, transfer: transfer, blockhash: hash, threshold: multisig.threshold, timeLock: multisig.timeLock,
            feeLamports: networkFee, transactionRentLamports: rents.0, proposalRentLamports: rents.1,
            creatorLamports: try VaultTransferPlanner.lamports(wallet), changes: changes, slot: slot, before: before
        )
    }

    func verifyExpiry(_ hash: VerifiedBlockhash) async throws {
        try await rpc.verifyMainnet()
        let expiry = try await rpc.checkBlockhashExpiry(lastValidBlockHeight: hash.lastValidBlockHeight, commitment: .confirmed)
        guard case .valid(let height, _, _, _, _, _) = expiry.decision,
              height < hash.lastValidBlockHeight,
              hash.lastValidBlockHeight - height <= BlockhashExpiry.protocolBlockhashValidityBlocks + BlockhashExpiry.blockhashHeightJitter
        else { throw VaultProposalError.expired }
        try Task.checkCancellation()
    }

    func verifyCreation(
        address: String, index: String, multisig: MultisigAccount, wallet: RpcAccountInfo,
        fee: UInt64, reserve: UInt64, pair: (RpcSimulationResult, RpcSimulationResult),
        checkTransaction: (RpcAccountInfo) throws -> Void
    ) async throws -> (UInt64, UInt64) {
        guard let a = pair.0.accounts, let b = pair.1.accounts, a.count == 4, b.count == 4,
              let payer = a[0], let tx = a[1], let proposal = a[2], let squad = a[3],
              let secondProposal = b[2], rpc.sameAccount(payer, b[0]), rpc.sameAccount(tx, b[1]),
              rpc.sameAccount(squad, b[3]), VaultTransferPlanner.system(payer),
              proposal.lamports == secondProposal.lamports
        else { throw VaultProposalError.simulation }
        try checkTransaction(tx)
        for entry in [proposal, secondProposal] {
            let record = try SquadsAccounts.decodeVerifiedProposal(entry, multisig: address, index: index)
            guard case .active = record.status, record.approved.isEmpty,
                  record.rejected.isEmpty, record.cancelled.isEmpty else { throw VaultProposalError.simulation }
        }
        // The active timestamp follows the discriminator, multisig, index and status tag.
        let one = try proposal.decodedData()
        let two = try secondProposal.decodedData()
        guard one.count >= 57, one.count == two.count, one.prefix(49) == two.prefix(49),
              one.dropFirst(57) == two.dropFirst(57) else { throw VaultProposalError.simulation }
        let updated = try SquadsAccounts.decodeVerifiedMultisig(squad)
        guard squad.address == address, updated.createKey == multisig.createKey, updated.bump == multisig.bump,
              updated.transactionIndex == index, updated.members == multisig.members,
              updated.staleTransactionIndex == multisig.staleTransactionIndex,
              updated.threshold == multisig.threshold, updated.timeLock == multisig.timeLock,
              updated.configAuthority == multisig.configAuthority, updated.rentCollector == multisig.rentCollector
        else { throw VaultProposalError.simulation }
        let size = try tx.decodedData().count
        async let transactionRent = rpc.verifiedRent(byteCount: size)
        async let proposalRent = rpc.verifiedRent(byteCount: one.count)
        let (txCost, proposalCost) = try await (transactionRent, proposalRent)
        let total = try VaultTransferPlanner.lamports(wallet)
        guard try VaultTransferPlanner.lamports(tx) == txCost,
              try VaultTransferPlanner.lamports(proposal) == proposalCost,
              fee > 0, total >= fee, total - fee >= txCost, total - fee - txCost >= proposalCost,
              try VaultTransferPlanner.lamports(payer) == total - fee - txCost - proposalCost
        else { throw VaultProposalError.fee }
        guard total - fee - txCost - proposalCost >= reserve else { throw VaultProposalError.rent }
        return (txCost, proposalCost)
    }

    private func verifyTransfer(
        _ details: VerifiedVaultTransfer, built: BuiltVaultProposal,
        before: [String: RpcAccountInfo], after: [String: RpcAccountInfo], slot: UInt64
    ) async throws -> VerifiedVaultTransfer {
        let input = details.request
        let asset = input.balance
        let actions = built.decoded.actions
        let failure = VaultProposalError.simulation
        guard actions.count == (details.createsTokenAccount ? 2 : 1),
              let last = actions.last, case .transfer(let transfer) = last,
              transfer.asset.mint.value == asset.mint, transfer.asset.decimals == Int(asset.decimals),
              transfer.from.value == asset.source, transfer.to.value == details.destination,
              transfer.amount.value == details.amountText, VaultTransferPlanner.system(after[asset.vault])
        else { throw failure }
        let vaultBalance = try VaultTransferPlanner.lamports(after[asset.vault])
        let target = details.destination
        guard let dest = after[target] else { throw failure }
        if let program = asset.tokenProgram {
            func count(_ account: RpcAccountInfo?, owner: String) throws -> UInt64 {
                try VaultTransferPlanner.tokens(account, program: program, mint: asset.mint, owner: owner)
            }
            func sameExceptAmount(_ key: String) throws -> Bool {
                guard let previous = before[key], let next = after[key], previous.lamports == next.lamports else {
                    return false
                }
                let a = try previous.decodedData()
                let b = try next.decodedData()
                return a.prefix(64) == b.prefix(64) && a.dropFirst(72) == b.dropFirst(72)
            }
            guard try count(after[asset.source], owner: asset.vault) == details.remaining,
                  try sameExceptAmount(asset.source) else { throw failure }
            let next = try count(dest, owner: input.recipient)
            if details.createsTokenAccount {
                guard case .tokenAccountCreate = actions[0], next == details.raw, before[target] == nil else {
                    throw failure
                }
                let bytes = try dest.decodedData()
                let rent = try await rpc.verifiedRent(byteCount: bytes.count)
                guard bytes[72] == 0, bytes[129] == 0,
                      try VaultTransferPlanner.lamports(dest) == rent,
                      asset.vaultLamports >= rent, asset.vaultLamports - rent == vaultBalance
                else { throw failure }
                guard vaultBalance >= asset.reserveLamports else { throw VaultProposalError.rent }
                return VerifiedVaultTransfer(
                    request: input, raw: details.raw, destination: target, createsTokenAccount: true,
                    recipientExists: details.recipientExists, recipientOnCurve: details.recipientOnCurve,
                    accountRentLamports: rent
                )
            }
            let old = try count(before[target], owner: input.recipient)
            guard next >= old, next - old == details.raw, try sameExceptAmount(target),
                  vaultBalance == asset.vaultLamports else { throw failure }
        } else {
            let old = try VaultTransferPlanner.lamports(before[target])
            let next = try VaultTransferPlanner.lamports(dest)
            // The member pays for this unsigned simulation. If they are also receiving
            // SOL, account for the simulated fee before comparing the recipient delta.
            var simulatedFee: UInt64 = 0
            if target == input.creator {
                simulatedFee = try await rpc.verifiedFee(for: built.simulation, minContextSlot: slot)
            }
            guard VaultTransferPlanner.system(dest), vaultBalance == details.remaining,
                  old <= UInt64.max - details.raw, old + details.raw >= simulatedFee,
                  next == old + details.raw - simulatedFee else { throw failure }
        }
        return details
    }
}
