import Foundation

/// Token names come from mainnet mint addresses. The wrapped and native balances are distinct.
public enum SwapAsset: String, CaseIterable, Equatable, Hashable, Sendable {
    case sol = "SOL", usdc = "USDC", usdt = "USDT", wrapped = "wSOL"

    public var tokenMint: String {
        switch self {
        case .sol, .wrapped: return "So11111111111111111111111111111111111111112"
        case .usdc: return "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"
        case .usdt: return "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB"
        }
    }
    public var mint: String { self == .sol ? "SOL" : tokenMint }
    public var decimals: UInt8 { self == .sol || self == .wrapped ? 9 : 6 }
    public func text(_ raw: UInt64) -> String { VaultTransferAmount.format(raw, decimals: decimals) }
    public func account(_ owner: String) throws -> String {
        try VaultTransferPlanner.associated(owner: owner, mint: tokenMint, program: DecodePrograms.token)
    }
    var asset: AssetRef {
        get throws { AssetRef(mint: try AssetMint(mint), symbol: rawValue, decimals: Int64(decimals)) }
    }
}

/// G-S1 mainnet venues and exact-in discriminants, from proof/gates/s1.json and
/// packages/swap/src/variants.ts. Only the audited pools and their reverse directions apply.
public enum SwapVenue: String, Equatable, Sendable {
    case one = "1DEX", byreal = "Byreal", raydium = "Raydium CLMM"
    case raydiumUSDC = "Raydium CLMM · USDC"

    public var label: String { self == .raydiumUSDC ? SwapVenue.raydium.rawValue : rawValue }

    public static func verified(label: String, pool: String) throws -> SwapVenue {
        guard let match = [SwapVenue.one, .byreal, .raydium, .raydiumUSDC].first(where: {
            $0.label == label && $0.pool == pool
        }) else { throw SwapError.route }
        return match
    }

    public var pool: String {
        switch self {
        case .one: return "DbuvwPuLvH8uy2B1sKuu18aCd2QpCvfZdfDtdRZztBd2"
        case .byreal: return "23XoPQqGw9WMsLoqTu8HMzJLD6RnXsufbKyWPLJywsCT"
        case .raydium: return "3nMFwZXwY1s1M5s8vYAHqd4wGs4iSxXE4LRoUMMYqEgF"
        case .raydiumUSDC: return "8sLbNZoA1cfnvMJLPfp98ZLAnFSYCFApfJKMbiXNLwxj"
        }
    }

    public var program: String {
        switch self {
        case .one: return "DEXYosS6oEGvk8uCDayvwEZz4qEyDJRf9nFgYCaqPMTm"
        case .byreal: return "REALQqNEomY6cQGZJUGwywTBD2UmDT32rZcNnfxQ5N2"
        case .raydium, .raydiumUSDC: return "CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK"
        }
    }

    var tag: UInt8 {
        switch self {
        case .one: return 48
        case .byreal: return 156
        case .raydium, .raydiumUSDC: return 26
        }
    }

    public func output(for input: SwapAsset) throws -> SwapAsset {
        let pair: (SwapAsset, SwapAsset)
        switch self {
        case .one, .raydiumUSDC: pair = (.usdc, .wrapped)
        case .byreal: pair = (.usdc, .usdt)
        case .raydium: pair = (.usdt, .wrapped)
        }
        if input.tokenMint == pair.0.tokenMint { return pair.1 }
        if input.tokenMint == pair.1.tokenMint { return pair.0 }
        throw SwapError.route
    }
}

public enum SwapError: Error, LocalizedError, Equatable, Sendable {
    case route, quote, expired, changed, unsafe, price, account, effects, wrapped, provider

    public var errorDescription: String? {
        switch self {
        case .route: return "No verified route for this pair and amount. Try another amount or pair."
        case .quote: return "The quote doesn’t match the chosen assets, amount and slippage."
        case .expired: return "The quote expired. Refresh before reviewing again."
        case .changed: return "The vault, account data or route changed. Refresh and review again."
        case .unsafe: return "An instruction, account or program could not be verified. Signing is blocked."
        case .price: return "The price moved outside the protected range. Request a new quote."
        case .account: return "Check the token accounts, their owners and the available balance."
        case .effects: return "The simulated balance changes don’t match this swap."
        case .wrapped: return "This vault has a wrapped SOL account. Choose wSOL to leave it open."
        case .provider: return "Jupiter couldn’t provide a quote. Check your connection and try again."
        }
    }
}

struct SwapTokenProof: Sendable, Equatable {
    // A fixed fee account may have no documented authority. In that case bind
    // its mint, program and address and require an unrelated, stable authority.
    let owner: String?
    let mint: String
}

/// The only way to obtain a recognized swap is to match the complete inner transaction.
/// This is deliberately separate from the general decoder registry. Raw app imports do
/// not gain permission to propose or approve a swap by including a Jupiter instruction.
public struct JupiterSwap: Sendable, Equatable {
    public static let program = "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4"
    public let vault: String
    public let sell: SwapAsset
    public let buy: SwapAsset
    public let source: String
    public let destination: String
    public let amount: UInt64
    public let quoted: UInt64
    public let minimum: UInt64
    public let slippageBps: UInt16
    public let venues: [SwapVenue]
    public let closesWrapped: Bool
    public let createsDestination: Bool
    public let instructions: [ResolvedInstruction]
    let programAccounts: [String: String]
    let tokenAccounts: [String: SwapTokenProof]

    public var route: String { venues.map(\.label).joined(separator: " → ") }
    public var decoded: DecodeResult {
        get throws {
            try DecodeResult(actions: [.swap(.init(
                sell: sell.asset, buy: buy.asset,
                sellAmount: Exact(sell.text(amount)), minBuyAmount: Exact(buy.text(minimum)),
                route: "Jupiter · " + route
            ))])
        }
    }

    public static func floor(_ out: UInt64, bps: UInt16) throws -> UInt64 {
        guard bps <= 10_000 else { throw SwapError.quote }
        let part = 10_000 - UInt64(bps)
        let minimum = out / 10_000 * part + (out % 10_000 * part) / 10_000
        guard minimum > 0 else { throw SwapError.quote }
        return minimum
    }

    /// Stored messages have global signer and writable bits. Jupiter's HTTP response
    /// carries per-instruction bits instead. Require the right representation explicitly.
    public enum Form: Equatable, Sendable { case wire, stored }

    public static func authenticate(
        _ instructions: [ResolvedInstruction], vault: String, form: Form
    ) throws -> JupiterSwap {
        try JupiterRouteBuilder(vault: vault).authenticate(instructions, form: form)
    }
}
