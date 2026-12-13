import Foundation

enum JupiterPending {
    /// An unexecuted keeper request can survive a cancelled or closed Squads
    /// record. Check both sets independently instead of trusting an inbox page.
    static func check(
        rpc: SolanaRpcClient, multisig: String, owner: String, market: JupiterMarket, opening: Bool,
        squad: MultisigAccount, minimum: UInt64, excluding: String? = nil
    ) async throws -> UInt64 {
        let position = try market.position(owner).address
        let blocked = try opening ? market.exposureAccounts(owner) : Set([position])
        let requestDisc = Base58.encode(Data([12,38,250,199,46,154,32,216]))
        let digest = try ByteCodec.hexDecode(ByteCodec.sha256Hex(Data("account:Proposal".utf8)))
        let proposalDisc = Base58.encode(digest.prefix(8))
        let proposals: SolanaRpcClient.ProgramListing
        let requests: SolanaRpcClient.ProgramListing
        do {
            async let a = rpc.verifiedProgramListing(
                program: SquadsPda.programId, filters: [
                    .memcmp(offset: 0, bytesB58: proposalDisc), .memcmp(offset: 8, bytesB58: multisig)
                ], minimum: minimum
            )
            async let b = rpc.verifiedProgramListing(
                program: JupiterPerpsDecoder.programId, filters: [
                    .memcmp(offset: 0, bytesB58: requestDisc), .memcmp(offset: 8, bytesB58: owner),
                    .memcmp(offset: 72, bytesB58: market.custody)
                ], minimum: minimum
            )
            (proposals,requests) = try await (a,b)
        } catch {
            try Task.checkCancellation()
            throw JupiterPositionError.discovery
        }
        for row in requests.accounts {
            let r = try JupiterWire(row, minimum: 208, discriminator: [12,38,250,199,46,154,32,216])
            guard r.key(8) == owner, r.key(40) == JupiterPerpsDecoder.pool, r.key(72) == market.custody
            else { throw JupiterPositionError.discovery }
            if blocked.contains(r.key(104)) { throw JupiterPositionError.waiting }
        }
        guard let current = UInt64(squad.transactionIndex), let stale = UInt64(squad.staleTransactionIndex)
        else { throw JupiterPositionError.discovery }
        var active = [(String, DerivedAddress)]()
        for row in proposals.accounts {
            let record = try SquadsAccounts.decodeProposal(row)
            let index = record.transactionIndex
            guard record.multisig == multisig, let number = UInt64(index), number > 0, number <= current else {
                throw JupiterPositionError.discovery
            }
            switch record.status {
            case .cancelled, .rejected, .executed: continue
            case .active, .draft:
                if number <= stale { continue }
            case .executing, .approved: break
            }
            _ = try SquadsAccounts.decodeVerifiedProposal(row, multisig: multisig, index: index)
            if index == excluding { continue }
            active.append((index, try SquadsPda.transaction(multisig: multisig, index: index)))
        }
        var slot = max(proposals.slot, requests.slot)
        for index in stride(from: 0, to: active.count, by: 9) {
            try Task.checkCancellation()
            let page = active.dropFirst(index).prefix(9)
            let keys = [multisig] + page.map { $0.1.address }
            let result = try await rpc.readVerified(keys, commitment: .confirmed, minContextSlot: slot)
            guard let parent = result.accounts.first ?? nil, try SquadsAccounts.decodeVerifiedMultisig(parent) == squad
            else { throw JupiterPositionError.changed }
            slot = parent.slot
            for (pair, data) in zip(page, result.accounts.dropFirst()) {
                guard let data else { throw JupiterPositionError.discovery }
                switch try SquadsAccounts.decode(data) {
                case .configTransaction(let config):
                    guard config.multisig == multisig, config.index == pair.0, config.bump == pair.1.bump
                    else { throw JupiterPositionError.discovery }
                case .vaultTransaction:
                    let record = try SquadsAccounts.decodeVerifiedVaultTransaction(data, multisig: multisig, index: pair.0)
                    if !blocked.isDisjoint(with: record.message.accountKeys) { throw JupiterPositionError.pending }
                    // An unresolved table may hide the position account.
                    if !record.message.addressTableLookups.isEmpty {
                        let keys = record.message.addressTableLookups.map(\.accountKey)
                        let tables = try await rpc.readVerified(keys, commitment: .confirmed, minContextSlot: slot)
                        let resolved = try tables.accounts.map { account -> LookupTableAccount in
                            guard let account else { throw JupiterPositionError.discovery }
                            let table = try LookupTables.decode(account)
                            guard table.deactivationSlot == String(UInt64.max), table.lastExtendedSlot < account.slot
                            else { throw JupiterPositionError.discovery }
                            slot = max(slot, account.slot)
                            return table
                        }
                        let ix = try StoredMessageCodec.decompile(record.message, lookupTables: resolved)
                        if ix.flatMap(\.accounts).contains(where: { blocked.contains($0.pubkey) }) {
                            throw JupiterPositionError.pending
                        }
                    }
                default: throw JupiterPositionError.discovery
                }
            }
        }
        return slot
    }
}
