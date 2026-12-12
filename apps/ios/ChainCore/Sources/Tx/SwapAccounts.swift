import Foundation

/// The provider may name tables but never supplies trusted addresses. Pool state
/// can move between price checks. All protected balances, programs, authorities,
/// lookup tables and proposal records must remain the same throughout a review.
struct SwapAccounts: Sendable, Equatable {
    let input: SwapInput
    let accounts: [String: RpcAccountInfo]
    let protected: Set<String>
    let mints: [String: Data]
    let authorities: [String: String]
    let tables: [LookupTableAccount]
    let funds: SwapFunds
    let slot: UInt64

    static func index(_ read: VerifiedReadResult) -> [String: RpcAccountInfo] {
        var result: [String: RpcAccountInfo] = [:]
        for row in read.accounts.compactMap({ $0 }) { result[row.address] = row }
        return result
    }

    static func read(
        rpc: SolanaRpcClient, input: SwapInput, swap: JupiterSwap, member: String,
        tableKeys: [String], records: [String], minimum: UInt64
    ) async throws -> SwapAccounts {
        let vault = input.vault
        let user = try SwapFunds.keys(vault: vault, sell: input.sell, buy: input.buy)
        let reserved = Set([member, input.multisig] + records)
        let instructions = swap.instructions
        let keys = Set(instructions.flatMap(\.accounts).map(\.pubkey) + instructions.map(\.programId))
        guard reserved.count == records.count + 2, reserved.isDisjoint(with: keys),
              !reserved.contains(vault), !reserved.contains(SquadsPda.programId),
              tableKeys.count <= 4, Set(tableKeys).count == tableKeys.count,
              Set(tableKeys).isDisjoint(with: keys.union(reserved).union(user)),
              swap.sell == input.sell, swap.buy == input.buy, swap.amount == input.amount,
              swap.vault == vault, swap.slippageBps == input.slippageBps else { throw SwapError.unsafe }
        var assets = Set([swap.sell, swap.buy])
        if swap.venues.count > 1 { assets.insert(.usdt) }
        let all = keys.union(user).union(reserved).union(tableKeys).union(assets.map(\.tokenMint))
        async let reserve = rpc.verifiedRent(byteCount: 0)
        async let rent = rpc.verifiedRent(byteCount: 165)
        let read = try await rpc.swapAccounts(all.sorted(), minContextSlot: minimum)
        var accounts = index(read)
        guard let wallet = accounts[member], VaultTransferPlanner.system(wallet), let squad = accounts[input.multisig]
        else { throw SwapError.account }
        _ = try SquadsAccounts.decodeVerifiedMultisig(squad)
        let slot = squad.slot
        var protected = reserved.union([vault, swap.source, swap.destination]).union(tableKeys)
        var mints: [String: Data] = [:]
        for asset in assets {
            guard let mint = accounts[asset.tokenMint], mint.owner == DecodePrograms.token else { throw VaultProposalError.mint }
            let checked = try VaultTransferPlanner.mintPrecision(mint)
            guard checked.decimals == asset.decimals else { throw VaultProposalError.mint }
            mints[asset.tokenMint] = checked.state
        }
        let tables = try tableKeys.map { address -> LookupTableAccount in
            guard let info = accounts[address] else { throw SwapError.unsafe }
            let table = try LookupTables.decode(info)
            guard table.deactivationSlot == String(UInt64.max), table.lastExtendedSlot < slot else { throw SwapError.unsafe }
            return table
        }
        let optionalBitmaps = try verifyPools(swap, accounts: accounts)
        for (address, program) in swap.programAccounts {
            if optionalBitmaps.contains(address), accounts[address] == nil { continue }
            guard let state = accounts[address], !state.executable, state.owner == program,
                  !state.dataB64.isEmpty else { throw SwapError.unsafe }
        }
        var authorities: [String: String] = [:]
        for (address, proof) in swap.tokenAccounts {
            guard let token = accounts[address] else { throw SwapError.account }
            let data = try token.decodedData()
            guard data.count == 165 else { throw SwapError.account }
            let owner = Base58.encode(data[32..<64])
            guard !reserved.contains(owner), owner != vault, proof.owner == nil || proof.owner == owner else {
                throw SwapError.unsafe
            }
            _ = try SwapFunds.token(token, mint: proof.mint, owner: owner, memberAccount: false)
            authorities[address] = owner
        }
        let required = Set(swap.venues.map(\.program) + [JupiterSwap.program])
        let known = Set([
            DecodePrograms.associatedToken, DecodePrograms.token, DecodePrograms.token2022,
            DecodePrograms.system, DecodePrograms.memos[1]
        ]).intersection(keys)
        let programs = required.union(known)
        for row in accounts.values where row.executable && !programs.contains(row.address) { throw SwapError.unsafe }
        let dataKeys = try programs.compactMap { program -> String? in
            guard let account = accounts[program], account.executable else { throw SwapError.unsafe }
            protected.insert(program)
            return try verifyProgram(account, strict: required.contains(program))
        }
        if !dataKeys.isEmpty {
            let versions = index(try await rpc.swapAccounts(dataKeys.sorted(), minContextSlot: slot, programHeaders: true))
            for address in dataKeys {
                guard let header = versions[address], !header.executable, header.owner == DecodePrograms.bpfUpgradeableLoader,
                      !all.contains(address) else { throw SwapError.unsafe }
                let data = try header.decodedData()
                guard data.count == 45, data.prefix(4).elementsEqual([3,0,0,0]), data[12] <= 1,
                      data[4..<12].reversed().reduce(UInt64(0), { ($0 << 8) | UInt64($1) }) <= slot
                else { throw SwapError.unsafe }
                protected.insert(address)
                accounts[address] = header
            }
        }
        let balances = try await SwapFunds.verify(
            vault: vault, sell: input.sell, buy: input.buy, accounts: accounts, reserve: reserve, rent: rent
        )
        guard !balances.needsMoreSOL else { throw VaultProposalError.rent }
        guard swap.amount <= balances.available, !balances.opensDestination || swap.createsDestination,
              !balances.opensDestination || accounts[swap.destination] == nil else { throw SwapError.account }
        return SwapAccounts(
            input: input, accounts: accounts, protected: protected, mints: mints, authorities: authorities,
            tables: tables, funds: balances, slot: slot
        )
    }

    private static func verifyProgram(_ row: RpcAccountInfo, strict: Bool) throws -> String? {
        if row.owner == DecodePrograms.bpfUpgradeableLoader {
            let bytes = try row.decodedData()
            let expected = try SquadsPda.findProgramAddress(
                seeds: [Base58.decodePublicKey(row.address)], programId: DecodePrograms.bpfUpgradeableLoader
            ).address
            guard bytes.count == 36, bytes.prefix(4).elementsEqual([2,0,0,0]),
                  Base58.encode(bytes.dropFirst(4)) == expected else { throw SwapError.unsafe }
            return expected
        }
        let loader = row.address == DecodePrograms.system
            ? "NativeLoader1111111111111111111111111111111" : "BPFLoader2111111111111111111111111111111111"
        guard !strict, row.owner == loader else { throw SwapError.unsafe }
        return nil
    }

    func compare(_ previous: SwapAccounts, rpc: SolanaRpcClient) throws {
        guard previous.protected == protected, previous.mints == mints,
              previous.authorities == authorities, previous.funds == funds, previous.tables == tables,
              previous.input == input, previous.slot <= slot else { throw SwapError.changed }
        for address in protected where !rpc.sameAccount(previous.accounts[address], accounts[address]) {
            throw SwapError.changed
        }
    }

    func simulate(
        swap: JupiterSwap, rpc: SolanaRpcClient, transaction: UnsignedTransaction
    ) async throws -> (SwapEffects, [VaultAccountChange]) {
        let keys = [swap.vault, swap.source, swap.destination]
        let pair = try await rpc.simulatePair(transaction: transaction, accounts: keys, minContextSlot: slot)
        guard let a = pair.0.accounts, let b = pair.1.accounts, a.count == keys.count, b.count == keys.count
        else { throw SwapError.effects }
        for receipt in [pair.0, pair.1] {
            let required = Set(swap.venues.map(\.program) + [JupiterSwap.program])
            let allowed = required.union([
                DecodePrograms.token, DecodePrograms.token2022, DecodePrograms.system,
                DecodePrograms.associatedToken, DecodePrograms.computeBudget, DecodePrograms.memos[1],
                SquadsPda.programId
            ])
            var invoked = Set<String>()
            for line in receipt.logs where line.hasPrefix("Program ") {
                let words = line.split(separator: " ")
                if words.count == 4, words[2] == "invoke", words[3].hasPrefix("[") {
                    invoked.insert(String(words[1]))
                }
            }
            guard required.isSubset(of: invoked), invoked.isSubset(of: allowed) else { throw SwapError.effects }
        }
        let changes = try keys.enumerated().map { i, key -> VaultAccountChange in
            guard rpc.sameAccount(a[i], b[i]) else { throw SwapError.effects }
            return VaultAccountChange(address: key, before: accounts[key], after: a[i])
        }
        let effects = try funds.verifyEffects(swap: swap, before: accounts, after: a, slot: min(pair.0.slot, pair.1.slot))
        return (effects, changes)
    }
}
