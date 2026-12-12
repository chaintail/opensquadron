import Foundation

/// Exact vault amounts. The member pays proposal fees separately. New ATAs
/// retain rent, while a temporary wSOL account returns its rent at close.
public struct SwapFunds: Sendable, Equatable {
    public let sell: SwapAsset
    public let buy: SwapAsset
    public let vault: String
    public let native: UInt64
    public let sellBalance: UInt64
    public let buyBalance: UInt64
    public let reserve: UInt64
    public let accountRent: UInt64
    public let opensDestination: Bool
    public let requiredSOL: UInt64
    public let available: UInt64

    public var wrapping: Bool { sell == .sol || buy == .sol }
    public var needsMoreSOL: Bool { native < requiredSOL }

    public func amount(percent: UInt64) -> UInt64 {
        guard (1...100).contains(percent) else { return 0 }
        return min(available, sellBalance / 100 * percent + sellBalance % 100 * percent / 100)
    }

    static func keys(vault: String, sell: SwapAsset, buy: SwapAsset) throws -> [String] {
        guard sell.tokenMint != buy.tokenMint else { throw SwapError.quote }
        return try [vault, sell.tokenMint, buy.tokenMint, sell.account(vault), buy.account(vault)]
    }

    static func verify(
        vault: String, sell: SwapAsset, buy: SwapAsset, accounts: [String: RpcAccountInfo], reserve: UInt64, rent: UInt64
    ) throws -> SwapFunds {
        typealias Planner = VaultTransferPlanner
        guard let wallet = accounts[vault], Planner.system(wallet), reserve > 0, rent > 0 else {
            throw VaultProposalError.vault
        }
        let native = try Planner.lamports(wallet)
        for asset in [sell, buy] {
            guard let mint = accounts[asset.tokenMint], mint.owner == DecodePrograms.token,
                  try Planner.mintPrecision(mint).decimals == asset.decimals else { throw VaultProposalError.mint }
        }
        func balance(_ asset: SwapAsset) throws -> UInt64 {
            let account = accounts[try asset.account(vault)]
            if asset == .sol {
                // Never close an existing wrapped balance as a side effect of a native swap.
                guard account == nil else { throw SwapError.wrapped }
                return native
            }
            guard let account else { return 0 }
            return try token(account, mint: asset.tokenMint, owner: vault, memberAccount: true)
        }
        let sold = try balance(sell)
        let received = try balance(buy)
        let opens = try buy != .sol && accounts[buy.account(vault)] == nil
        var needed = reserve
        if sell == .sol || buy == .sol { needed = try sum(needed, rent) }
        if opens { needed = try sum(needed, rent) }
        return SwapFunds(
            sell: sell, buy: buy, vault: vault, native: native, sellBalance: sold, buyBalance: received,
            reserve: reserve, accountRent: rent, opensDestination: opens, requiredSOL: needed,
            available: native < needed ? 0 : (sell == .sol ? native - needed : sold)
        )
    }

    static func sum(_ a: UInt64, _ b: UInt64) throws -> UInt64 {
        let result = a.addingReportingOverflow(b)
        guard !result.overflow else { throw SwapError.account }
        return result.partialValue
    }

    static func token(
        _ account: RpcAccountInfo, mint: String, owner: String, memberAccount: Bool
    ) throws -> UInt64 {
        let data = try account.decodedData()
        guard !account.executable, account.owner == DecodePrograms.token, data.count == 165, data[108] == 1,
              try data.prefix(32) == Base58.decodePublicKey(mint),
              try data[32..<64] == Base58.decodePublicKey(owner)
        else { throw SwapError.account }
        func value(_ start: Int) -> UInt64 {
            data[start..<(start + 8)].reversed().reduce(0) { ($0 << 8) | UInt64($1) }
        }
        if memberAccount {
            guard data[72..<76].allSatisfy({ $0 == 0 }), value(121) == 0, data[129..<133].allSatisfy({ $0 == 0 })
            else { throw SwapError.account }
        }
        let raw = value(64)
        if mint == SwapAsset.wrapped.tokenMint {
            guard data[109..<113].elementsEqual([1,0,0,0]),
                  try sum(value(113), raw) == VaultTransferPlanner.lamports(account) else { throw SwapError.account }
        } else if !data[109..<113].allSatisfy({ $0 == 0 }) { throw SwapError.account }
        return raw
    }
}

public struct SwapEffects: Sendable, Equatable {
    public let funds: SwapFunds
    public let received: UInt64
    public let remaining: UInt64
    public let retainedRent: UInt64
    public let nativeAfter: UInt64
    public let minimumNativeAfter: UInt64
    public let slot: UInt64
}

extension SwapFunds {
    func verifyEffects(
        swap: JupiterSwap, before: [String: RpcAccountInfo], after: [RpcAccountInfo?], slot: UInt64
    ) throws -> SwapEffects {
        guard after.count == 3, let wallet = after[0], wallet.address == vault,
              VaultTransferPlanner.system(wallet), swap.amount <= available else { throw SwapError.effects }
        let nativeAfter = try VaultTransferPlanner.lamports(wallet)
        var retained = opensDestination ? accountRent : 0
        if sell == .sol && !swap.closesWrapped { retained = try Self.sum(retained, accountRent) }
        guard native >= retained else { throw SwapError.effects }
        let availableSOL = native - retained

        func count(_ account: RpcAccountInfo?, address: String, asset: SwapAsset) throws -> UInt64 {
            guard let account, account.address == address else { throw SwapError.effects }
            let raw = try Self.token(account, mint: asset.tokenMint, owner: vault, memberAccount: true)
            let data = try account.decodedData()
            if let previous = before[address] {
                let old = try previous.decodedData()
                guard old.prefix(64) == data.prefix(64), old.dropFirst(72) == data.dropFirst(72),
                      asset == .wrapped || account.lamports == previous.lamports else { throw SwapError.effects }
            } else {
                let expected = try Self.sum(accountRent, asset == .wrapped ? raw : 0)
                guard try VaultTransferPlanner.lamports(account) == expected else { throw SwapError.effects }
            }
            return raw
        }

        let remaining: UInt64
        if sell == .sol {
            if swap.closesWrapped {
                guard after[1] == nil else { throw SwapError.effects }
            } else {
                guard try count(after[1], address: swap.source, asset: .wrapped) == 0 else { throw SwapError.effects }
            }
            guard availableSOL >= swap.amount, nativeAfter == availableSOL - swap.amount else { throw SwapError.effects }
            remaining = nativeAfter
        } else {
            remaining = try count(after[1], address: swap.source, asset: sell)
            guard remaining == sellBalance - swap.amount else { throw SwapError.effects }
        }

        let received: UInt64
        if buy == .sol {
            guard swap.closesWrapped, after[2] == nil, nativeAfter >= native else { throw SwapError.effects }
            received = nativeAfter - native
        } else {
            let balance = try count(after[2], address: swap.destination, asset: buy)
            guard balance >= buyBalance, sell == .sol || nativeAfter == availableSOL else { throw SwapError.effects }
            received = balance - buyBalance
        }
        guard nativeAfter >= reserve else { throw SwapError.effects }
        try swap.checkPrice(received)
        let minimumNativeAfter = buy == .sol ? try Self.sum(native, swap.minimum) : nativeAfter
        return SwapEffects(
            funds: self, received: received, remaining: remaining, retainedRent: retained,
            nativeAfter: nativeAfter, minimumNativeAfter: minimumNativeAfter, slot: slot
        )
    }
}
