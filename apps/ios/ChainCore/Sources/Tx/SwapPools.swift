import Foundation

extension SwapAccounts {
    /// Re-read liquidity on every signing boundary. The local route decoder
    /// fixes the pool, reserve pairs and programs. Concentrated pools also use
    /// moving tick addresses, which must be derived from this particular pool.
    static func verifyPools(_ swap: JupiterSwap, accounts: [String: RpcAccountInfo]) throws -> Set<String> {
        guard let route = swap.instructions.first(where: { $0.programId == JupiterSwap.program }) else {
            throw SwapError.route
        }
        var current = swap.sell
        var bitmaps = Set<String>()
        for (i, venue) in swap.venues.enumerated() {
            guard let first = route.accounts.firstIndex(where: { $0.pubkey == venue.program }) else {
                throw SwapError.unsafe
            }
            let n = venue == .one ? 12 : (venue == .byreal ? 21 : 15)
            guard first + n <= route.accounts.count else { throw SwapError.unsafe }
            let keys = route.accounts[first..<(first + n)].map(\.pubkey)
            let next = try venue.output(for: current)
            let minimum = i == swap.venues.count - 1 ? swap.minimum : 1
            let offset = venue == .one ? 4 : 6
            for (position, mint, required) in [(offset, current.tokenMint, UInt64(1)), (offset + 1, next.tokenMint, minimum)] {
                let key = keys[position]
                guard let info = accounts[key], let proof = swap.tokenAccounts[key],
                      let owner = proof.owner, proof.mint == mint, owner != swap.vault,
                      try SwapFunds.token(info, mint: mint, owner: owner, memberAccount: false) >= required
                else { throw SwapError.account }
            }
            if venue != .one {
                let bitmap = try verifyConcentratedPool(
                    venue, keys: keys, input: current.tokenMint, output: next.tokenMint, accounts: accounts
                )
                bitmaps.insert(bitmap)
            }
            current = next
        }
        guard current.tokenMint == swap.buy.tokenMint else { throw SwapError.unsafe }
        return bitmaps
    }

    private static func verifyConcentratedPool(
        _ venue: SwapVenue, keys: [String], input: String, output: String, accounts: [String: RpcAccountInfo]
    ) throws -> String {
        func derive(_ seed: String, _ values: [Data]) throws -> String {
            try SquadsPda.findProgramAddress(seeds: [Data(seed.utf8)] + values, programId: venue.program).address
        }
        let a = try Base58.decodePublicKey(input)
        let b = try Base58.decodePublicKey(output)
        let config = try Base58.decodePublicKey(keys[2])
        let pool = try Base58.decodePublicKey(venue.pool)
        let byreal = venue == .byreal
        let bitmap = try derive("pool_tick_array_bitmap_extension", [pool])
        let first = a.lexicographicallyPrecedes(b)
        guard keys[3] == venue.pool,
              try derive("pool", [config, first ? a : b, first ? b : a]) == venue.pool,
              try derive("pool_vault", [pool, a]) == keys[6], try derive("pool_vault", [pool, b]) == keys[7],
              keys[byreal ? 14 : 11] == bitmap else { throw SwapError.unsafe }
        if let row = accounts[bitmap] {
            guard row.owner == venue.program, !row.executable else { throw SwapError.unsafe }
        }
        if byreal {
            guard try derive("observation", [pool]) == keys[8] else { throw SwapError.unsafe }
        } else {
            guard let row = accounts[venue.pool], let bytes = try? row.decodedData(), bytes.count >= 233,
                  Base58.encode(bytes[201..<233]) == keys[8] else { throw SwapError.unsafe }
        }
        for i in byreal ? [15, 16, 17] : [10, 12, 13] {
            guard let row = accounts[keys[i]], row.owner == venue.program, !row.executable,
                  let bytes = try? row.decodedData(), bytes.count >= 44, bytes[8..<40] == pool,
                  try derive("tick_array", [pool, Data(bytes[40..<44].reversed())]) == row.address
            else { throw SwapError.unsafe }
        }
        return bitmap
    }
}
