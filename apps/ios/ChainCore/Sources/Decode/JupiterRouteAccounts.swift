import Foundation

extension JupiterRouteBuilder {
    /// Account order follows the two G-S1 transactions and the v2 account headers in
    /// packages/swap/src/decode.ts. Only the tick accounts can
    /// move with liquidity. The signing path verifies their owners from the RPC pair.
    struct Bindings {
        var keys: [Meta] = []
        var programAccounts: [String: String] = [:]
        var tokenAccounts: [String: SwapTokenProof] = [:]

        mutating func record(_ address: String, owner: String?, asset: SwapAsset) throws {
            let proof = SwapTokenProof(owner: owner, mint: asset.tokenMint)
            guard tokenAccounts[address] == nil || tokenAccounts[address] == proof else { throw SwapError.unsafe }
            tokenAccounts[address] = proof
        }
    }

    func bind(
        _ plan: Plan, input: SwapAsset, output: SwapAsset, source: String, destination: String, keys: [Meta]
    ) throws -> Bindings {
        var result = Bindings()
        let authority = plan.authority ?? vault
        let ownerKey = key(authority)
        if plan.v2, let shared = plan.authority {
            result.keys = [
                ownerKey, key(vault, signer: true), write(source), write(try input.account(shared)),
                write(try output.account(shared)), write(destination), key(input.tokenMint), key(output.tokenMint),
                key(token), key(token), key(eventAuthority), key(jupiter)
            ]
        } else if plan.v2 {
            result.keys = [
                key(vault, signer: true), write(source), write(destination), key(input.tokenMint), key(output.tokenMint),
                key(token), key(token), key(jupiter), key(eventAuthority), key(jupiter)
            ]
        } else if let shared = plan.authority {
            result.keys = [
                key(token), ownerKey, key(vault, signer: true), write(source), write(try input.account(shared)),
                write(try output.account(shared)), write(destination), key(input.tokenMint), key(output.tokenMint),
                key(jupiter), key(jupiter), key(eventAuthority), key(jupiter)
            ]
        } else {
            result.keys = [
                key(token), key(vault, signer: true), write(source), write(destination), key(jupiter),
                key(output.tokenMint), key(jupiter), key(eventAuthority), key(jupiter)
            ]
        }
        var current = input
        for venue in plan.venues {
            let next = try venue.output(for: current)
            let from = try current.account(authority)
            let to = try next.account(authority)
            if authority != vault {
                try result.record(from, owner: authority, asset: current)
                try result.record(to, owner: authority, asset: next)
            }
            result.programAccounts[venue.pool] = venue.program
            result.keys.append(key(venue.program))
            switch venue {
            case .one:
                try bindOne(&result, current: current, from: from, to: to, given: keys)
            case .byreal:
                let config = "96FHuHDcv9FL55qhoBoUGAmxZg9XM47fBM3t2vdefGW2"
                let usdc = "6nMF76wKdFZaE78eRRDcNikVw1jMKMC4zoj7ibq1N25f"
                let usdt = "J9WJF4NbJwio4DiKiTGsb7uDnxbruWjEVkj7M6bLhCRa"
                let oracle = "EWXF1h46ahk9i4c768wRCxxWjR7eEDs3PAvFwms95hqf"
                try result.record(usdc, owner: venue.pool, asset: .usdc)
                try result.record(usdt, owner: venue.pool, asset: .usdt)
                result.programAccounts[config] = venue.program
                result.programAccounts[oracle] = venue.program
                result.keys += [
                    ownerKey, key(config), write(venue.pool), write(from), write(to),
                    write(current == .usdc ? usdc : usdt), write(current == .usdc ? usdt : usdc),
                    write(oracle), key(token), key(DecodePrograms.token2022), key(DecodePrograms.memos[1]),
                    key(current.tokenMint), key(next.tokenMint), key("AsotAq6Hb5KW6bAExHq2hJctDNuErLEjaVSaR4yJ5WEj")
                ]
                try ticks(3, venue: venue, bindings: &result, given: keys)
                result.keys += [
                    key("Dpw1EAVrSB1ibxiDQyTAW6Zip3J4Btk2x4SgApQCeFbX"),
                    key("HT2PLQBcG5EiCcNSaMHAjSgd9F98ecpATbk4Sk5oYuM"), key(jupiter)
                ]
            case .raydium, .raydiumUSDC:
                let config = "9iFER3bpjf1PTTCQCfTRu17EJgvsxo9pVyA9QWwEuX4x"
                let usdc = venue == .raydiumUSDC
                let stable = usdc ? "6mK4Pxs6GhwnessH7CvPivqDYauiHZmAdbEFDpXFk9zt" : "2n6fxuD6PA5NYgEnXXYMh2iWD1JBJ1LGf76kFJAayZmX"
                let sol = usdc ? "6P4tvbzRY6Bh3MiWDHuLqyHywovsRwRpfskPvyeSoHsz" : "AbcuyoPeYnddzFoFQudsiFka8qd6tTwvLgxwtpTKTpKC"
                let oracle = usdc ? "3MsJXVvievxAbsMsaT6TS4i6oMitD9jazucuq3X234tC" : "Cqb16WaM7dDDP8koxYASDJLWgan4STDB1R3LiSH8r3GR"
                try result.record(stable, owner: venue.pool, asset: usdc ? .usdc : .usdt)
                try result.record(sol, owner: venue.pool, asset: .wrapped)
                result.programAccounts[config] = venue.program
                result.programAccounts[oracle] = venue.program
                result.keys += [
                    ownerKey, key(config), write(venue.pool), write(from), write(to),
                    write(current == .wrapped ? sol : stable), write(current == .wrapped ? stable : sol),
                    write(oracle), key(token)
                ]
                try ticks(4, venue: venue, bindings: &result, given: keys)
                result.keys.append(key(jupiter))
            }
            current = next
        }
        guard current == output else { throw SwapError.unsafe }
        return result
    }

    private func ticks(_ count: Int, venue: SwapVenue, bindings: inout Bindings, given: [Meta]) throws {
        for _ in 0..<count {
            let index = bindings.keys.count
            guard index < given.count else { throw SwapError.route }
            let address = given[index].pubkey
            guard given.lazy.filter({ $0.pubkey == address }).count == 1,
                  address != vault, bindings.programAccounts[address] == nil,
                  bindings.tokenAccounts[address] == nil else { throw SwapError.unsafe }
            bindings.programAccounts[address] = venue.program
            bindings.keys.append(write(address))
        }
    }

    private func bindOne(
        _ result: inout Bindings, current: SwapAsset, from: String, to: String, given: [Meta]
    ) throws {
        guard given.count == result.keys.count + 11 else { throw SwapError.route }
        let owner = "Enc6rB84ZwGxZU8aqAF41dRJxg3yesiJgD7uJFVhMraM"
        let usdc = "AHFAv95Z67xnPYuHTf5a9uMEHdXFvbQvwc4EazY3tpt7"
        let sol = "HZ5JFB1ZoZs6NQLr7bb4MMEXDgty4Vs1ZghoyX35mNnV"
        try result.record(usdc, owner: owner, asset: .usdc)
        try result.record(sol, owner: owner, asset: .wrapped)
        let primary = "ATowQwFzdJBJ9VFSfoNKmuB8GiSeo8foM5vRriwmKmFB"
        let partner = "45ruCyfdRkWpRNGEqWzjCiXRHkZs8WXCLQ67Pnpye7Hp"
        let commission = try current.account(primary)
        // Both secondary collectors use fixed non-associated token accounts.
        let referral = current == .usdc ? "52ZjrBJDGueUBegcdknHZcwa5bnAiJcAJ65hgymxDdRB" : "DuFXxPxAyJhHj4gMpE8As1Ta4nSSVXv8xfEDRrWQmJ9G"
        try result.record(commission, owner: primary, asset: current)
        try result.record(referral, owner: current == .usdc ? partner : nil, asset: current)
        result.keys += [
            key("5nmAbnjJfW1skrPvYjLTBNdhoKzJfznnbvDcM8G2U7Ki"), write(SwapVenue.one.pool), key(owner),
            write(current == .usdc ? usdc : sol), write(current == .usdc ? sol : usdc),
            write(vault), write(from), write(to), write(commission), write(referral), key(token)
        ]
    }
}
