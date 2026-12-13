import Foundation

/// The proposal keeps each instruction in place. Only accounting groups
/// amounts by mint and the resulting changes by account.
public struct WebsitePaymentReview: Equatable, Sendable {
    public struct Total: Equatable, Sendable {
        public let transfer: DecodedActionTransfer
        public let amount: String
        public let raw: UInt64
        public var unit: String { VaultPaymentSummary.unit(transfer.asset) }
    }

    public let summary: VaultPaymentSummary
    public let lines: [VerifiedVaultTransfer]
    public let totals: [Total]
    public let accountRentLamports: UInt64
    public let remainingLamports: UInt64
    public var repeatedOwner: Bool { Set(lines.map(\.request.recipient)).count < lines.count }

    /// Resolve owners before the anchored read so the final read can include
    /// every token account and owner. A setup identifies a prospective owner
    /// only when its exact associated address independently checks out.
    static func owners(
        _ built: BuiltVaultProposal, summary: VaultPaymentSummary, rpc: SolanaRpcClient, minimum: UInt64
    ) async throws -> [String: String] {
        var owners = [String: String]()
        let tokens = Set(summary.payments.filter { $0.asset.mint.value != "SOL" }.map(\.to.value))
        guard !tokens.isEmpty else { return owners }
        for ix in built.request.instructions where ix.programId == DecodePrograms.associatedToken {
            let keys = ix.accounts
            guard keys.count == 6, tokens.contains(keys[1].pubkey), owners[keys[1].pubkey] == nil,
                  try VaultTransferPlanner.associated(
                    owner: keys[2].pubkey, mint: keys[3].pubkey, program: keys[5].pubkey
                  ) == keys[1].pubkey else { throw VaultProposalError.tokenAccount }
            owners[keys[1].pubkey] = keys[2].pubkey
        }
        let existing = tokens.subtracting(owners.keys).sorted()
        if !existing.isEmpty {
            let pair = try await rpc.readVerified(existing, commitment: .confirmed, minContextSlot: minimum)
            guard pair.read.match, pair.accounts.count == existing.count else { throw VaultProposalError.changed }
            for (target, account) in zip(existing, pair.accounts) {
                guard let account, account.address == target, account.slot >= minimum,
                      VaultTransferPlanner.programs.contains(account.owner),
                      let bytes = try? account.decodedData(), bytes.count >= 165 else { throw VaultProposalError.tokenAccount }
                owners[target] = Base58.encode(bytes[32..<64])
            }
        }
        return owners
    }

    init(
        _ built: BuiltVaultProposal, summary: VaultPaymentSummary, owners: [String: String],
        before: [String: RpcAccountInfo], after: [String: RpcAccountInfo], reserve: UInt64,
        rpc: SolanaRpcClient
    ) async throws {
        let request = built.request
        let failure = VaultProposalError.simulation
        let vault = built.vault
        let actions = built.decoded.actions
        guard VaultPaymentSummary(actions) == summary, !summary.hasOtherActions,
              (2...VaultPaymentRequest.maximum).contains(summary.payments.count),
              summary.accountSetups + summary.payments.count == actions.count, request.memo == nil
        else { throw WebsiteRequestError.changed }
        var rents = [String: UInt64]()
        for ix in request.instructions where ix.programId == DecodePrograms.associatedToken {
            guard ix.accounts.count == 6 else { throw VaultProposalError.tokenAccount }
            let program = ix.accounts[5].pubkey
            if before[ix.accounts[1].pubkey] == nil, rents[program] == nil {
                rents[program] = try await rpc.verifiedRent(byteCount: program == DecodePrograms.token2022 ? 170 : 165)
            }
        }
        let checked = try StoredPaymentReview(
            vault: vault, payloadHash: ByteCodec.sha256Hex(try ByteCodec.decodeCanonicalBase64(built.transaction.wireB64)),
            instructions: request.instructions, actions: actions, accounts: before, reserve: reserve, rentByProgram: rents
        )
        let vaultCost = checked.accountRentLamports
        var prepared = [VerifiedVaultTransfer]()
        var firstByMint = [DecodedActionTransfer]()
        var debits = [String: UInt64](), credits = [String: UInt64]()
        var expected = Set([vault])
        func add(_ lhs: UInt64, _ rhs: UInt64) throws -> UInt64 {
            guard lhs <= UInt64.max - rhs else { throw VaultProposalError.balance }
            return lhs + rhs
        }

        for item in summary.payments {
            let mint = item.asset.mint.value
            let asset = try VaultTransferPlanner.balance(
                multisig: request.multisig, index: request.vaultIndex, mint: mint, accounts: before, reserve: reserve
            )
            let destination = item.to.value
            let owner = owners[destination] ?? destination
            guard asset.source == item.from.value, asset.decimals == item.asset.decimals,
                  owner != request.creator, owner != built.transactionAddress, owner != built.proposalAddress,
                  mint == "SOL" || owners[destination] != nil else { throw VaultProposalError.recipient }
            let input = VaultTransferRequest(
                balance: asset, creator: request.creator, recipient: owner, amount: item.amount.value
            )
            let transfer = try VaultTransferPlanner.plan(input, accounts: before, reserve: reserve).1
            guard transfer.destination == destination,
                  transfer.createsTokenAccount == checked.newTokenAccounts.contains(destination)
            else { throw VaultProposalError.tokenAccount }
            let first = credits[destination] == nil
            let create = first && transfer.createsTokenAccount
            let rent = create ? (rents[asset.tokenProgram ?? ""] ?? 0) : 0
            if debits[mint] == nil { firstByMint.append(item) }
            debits[mint] = try add(debits[mint] ?? 0, transfer.raw)
            credits[destination] = try add(credits[destination] ?? 0, transfer.raw)
            expected.formUnion([asset.source, destination])
            prepared.append(VerifiedVaultTransfer(
                request: input, raw: transfer.raw, destination: destination, createsTokenAccount: create,
                recipientExists: transfer.recipientExists, recipientOnCurve: transfer.recipientOnCurve,
                accountRentLamports: rent
            ))
        }
        // A destination's owner may be writable only if the same request also
        // pays that owner directly in SOL. All other extra writes are refused.
        let writable = Set(request.instructions.flatMap(\.accounts).filter(\.isWritable).map(\.pubkey))
        guard expected == writable, Set(after.keys).isSubset(of: expected),
              VaultTransferPlanner.system(after[vault]) else { throw failure }
        let initial = try VaultTransferPlanner.lamports(before[vault])
        let spent = try add(debits["SOL"] ?? 0, vaultCost)
        guard spent <= initial, try VaultTransferPlanner.lamports(after[vault]) == initial - spent,
              after[vault] != nil || (before[vault] == nil && spent == 0) else { throw failure }

        func unchanged(_ key: String) throws -> Bool {
            guard let old = before[key], let new = after[key], old.lamports == new.lamports else { return false }
            let a = try old.decodedData(), b = try new.decodedData()
            return a.prefix(64) == b.prefix(64) && a.dropFirst(72) == b.dropFirst(72)
        }
        var seen = Set<String>()
        for line in prepared where seen.insert(line.destination).inserted {
            let key = line.destination, owner = line.request.recipient, asset = line.request.balance
            guard let count = credits[key], let end = after[key] else { throw failure }
            if let program = asset.tokenProgram {
                guard let debit = debits[asset.mint], asset.raw >= debit,
                      try VaultTransferPlanner.tokens(after[asset.source], program: program, mint: asset.mint, owner: vault)
                        == asset.raw - debit,
                      try unchanged(asset.source) else { throw failure }
                let next = try VaultTransferPlanner.tokens(end, program: program, mint: asset.mint, owner: owner)
                if line.createsTokenAccount {
                    let bytes = try end.decodedData()
                    guard next == count, bytes.count == (program == DecodePrograms.token2022 ? 170 : 165),
                          bytes[72] == 0, bytes[129] == 0, line.accountRentLamports > 0,
                          try VaultTransferPlanner.lamports(end) == line.accountRentLamports else { throw failure }
                } else {
                    let old = try VaultTransferPlanner.tokens(before[key], program: program, mint: asset.mint, owner: owner)
                    guard try unchanged(key), next >= old, next - old == count else { throw failure }
                }
            } else {
                let old = try VaultTransferPlanner.lamports(before[key])
                guard VaultTransferPlanner.system(end), try VaultTransferPlanner.lamports(end) == add(old, count)
                else { throw failure }
            }
        }
        self.summary = summary
        accountRentLamports = vaultCost
        remainingLamports = initial - spent
        lines = prepared
        totals = try firstByMint.map { item in
            guard let raw = debits[item.asset.mint.value], let decimals = UInt8(exactly: item.asset.decimals)
            else { throw failure }
            return Total(transfer: item, amount: VaultTransferAmount.format(raw, decimals: decimals), raw: raw)
        }
    }
}
