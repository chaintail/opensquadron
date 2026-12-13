import Foundation

/// Allocation sizes come from the local program measurement in G-J1. Rent
/// amounts are always refreshed on both providers for these exact lengths.
public struct JupiterRent: Sendable, Equatable {
    public let reserve, request, token, position: UInt64
    public let total: UInt64
    public let createsPosition: Bool
    public let createsDestination: Bool

    init(reserve: UInt64, request: UInt64, token: UInt64, position: UInt64,
         createsPosition: Bool, createsDestination: Bool) throws {
        guard reserve > 0, request > 0, token > 0, !createsPosition || position > 0
        else { throw VaultProposalError.rent }
        let sum = JupiterUnits(request) + JupiterUnits(token) * (createsDestination ? 2 : 1)
        total = try (sum + JupiterUnits(createsPosition ? position : 0)).wire()
        self.reserve = reserve
        self.request = request
        self.token = token
        self.position = position
        self.createsPosition = createsPosition
        self.createsDestination = createsDestination
    }

    static func read(rpc: SolanaRpcClient, position: Bool, destination: Bool) async throws -> Self {
        async let reserve = rpc.verifiedRent(byteCount: 0)
        async let request = rpc.verifiedRent(byteCount: 312)
        async let token = rpc.verifiedRent(byteCount: 165)
        let slot = position ? try await rpc.verifiedRent(byteCount: 216) : 0
        return try await Self(reserve: reserve, request: request, token: token, position: slot,
                              createsPosition: position, createsDestination: destination)
    }
}

extension JupiterRequest {
    var effectKeys: [String] { [vault, tokenAccount, position, request.address, escrow] }

    /// Parse the complete market request, including absence of referral,
    /// alternate swap, trigger and minimum-out parameters. No inference from
    /// logs or token transfers. A request is still waiting for the keeper.
    func checkRequest(_ info: RpcAccountInfo, rent: UInt64, now: Int64) throws -> Int64 {
        let r = try JupiterWire(info, minimum: 312, discriminator: [12,38,250,199,46,154,32,216])
        let end = entering ? 217 : 218
        let timestamp = r.int(168), update = r.int(176)
        guard info.address == request.address, try VaultTransferPlanner.lamports(info) == rent,
              r.bytes.count == 312, r.key(8) == vault, r.key(40) == JupiterPerpsDecoder.pool,
              r.key(72) == market.custody, r.key(104) == position, r.key(136) == market.mint,
              timestamp > 0, now >= 0, timestamp <= now / 1_000 + 5, timestamp >= now / 1_000 - 15,
              update == 0 || update == timestamp,
              r.number(184) == size, r.number(192) == margin,
              r.bytes[200] == (entering ? 1 : 2), r.bytes[201] == 0, r.bytes[202] == market.tag,
              r.bytes[203] == 1, r.number(204) == limit, r.bytes[212..<216].allSatisfy({ $0 == 0 }),
              entering ? r.bytes[216] == 0 : r.bytes[216..<218].elementsEqual([1, 1]),
              r.bytes[end] == 0, r.number(end + 1) == index, r.bytes[end + 9] == request.bump,
              r.bytes[(end + 10)...].allSatisfy({ $0 == 0 }) else { throw JupiterPositionError.simulation }
        return timestamp
    }

    func simulate(
        transaction: UnsignedTransaction, rpc: SolanaRpcClient, before: [String: RpcAccountInfo],
        rent: JupiterRent, slot: UInt64, now: @Sendable () -> Int64
    ) async throws -> ([VaultAccountChange], UInt64) {
        let pair = try await rpc.simulatePair(transaction: transaction, accounts: effectKeys, minContextSlot: slot)
        let time = now()
        guard let a = pair.0.accounts, let b = pair.1.accounts, a.count == effectKeys.count,
              b.count == a.count else { throw JupiterPositionError.simulation }
        let first = try effects(a, before: before, rent: rent, rpc: rpc, at: time)
        let second = try effects(b, before: before, rent: rent, rpc: rpc, at: time)
        guard max(first, second) - min(first, second) <= 5 else { throw JupiterPositionError.simulation }
        // Timestamps in newly allocated records may differ between slots. All
        // other bytes and lamport amounts must match the independently checked pair.
        for i in a.indices {
            if i == 3 || (i == 2 && rent.createsPosition) {
                let start = i == 3 ? 168 : 136
                guard let x = try a[i]?.decodedData(), let y = try b[i]?.decodedData(),
                      x.prefix(start) == y.prefix(start), x.dropFirst(start + 16) == y.dropFirst(start + 16)
                else { throw JupiterPositionError.simulation }
            } else if !rpc.sameAccount(a[i], b[i]) { throw JupiterPositionError.simulation }
        }
        return (effectKeys.enumerated().map { i, key in
            VaultAccountChange(address: key, before: before[key], after: a[i])
        }, max(pair.0.slot, pair.1.slot))
    }

    func effects(_ rows: [RpcAccountInfo?], before: [String: RpcAccountInfo],
                 rent: JupiterRent, rpc: SolanaRpcClient, at now: Int64) throws -> Int64 {
        let mismatch = JupiterPositionError.simulation
        guard rows.count == effectKeys.count,
              zip(effectKeys, rows).allSatisfy({ key, row in key == row?.address }),
              let wallet = rows[0], let destination = rows[1], let postPosition = rows[2],
              let ticket = rows[3], let locked = rows[4], before[request.address] == nil, before[escrow] == nil,
              VaultTransferPlanner.system(wallet), VaultTransferPlanner.system(before[vault])
        else { throw mismatch }
        let opened = try checkRequest(ticket, rent: rent.request, now: now)
        let old = try VaultTransferPlanner.lamports(before[vault])
        let balance = try VaultTransferPlanner.lamports(wallet)
        guard old >= rent.total, balance == old - rent.total, balance >= rent.reserve,
              try VaultTransferPlanner.lamports(locked) == rent.token,
              try SwapFunds.token(locked, mint: market.mint, owner: request.address, memberAccount: true) == margin
        else { throw mismatch }
        let remaining = try SwapFunds.token(destination, mint: market.mint, owner: vault, memberAccount: true)
        if let source = before[tokenAccount] {
            let available = try SwapFunds.token(source, mint: market.mint, owner: vault, memberAccount: true)
            let x = try source.decodedData(), y = try destination.decodedData()
            guard !rent.createsDestination, source.lamports == destination.lamports, available >= margin,
                  available - margin == remaining, x.prefix(64) == y.prefix(64), x.dropFirst(72) == y.dropFirst(72)
            else { throw mismatch }
        } else {
            guard !entering, rent.createsDestination, remaining == 0,
                  try VaultTransferPlanner.lamports(destination) == rent.token else { throw mismatch }
        }
        let state = try JupiterHoldingState(postPosition, owner: vault, market: market)
        if entering {
            guard state.size == 0, state.margin == 0 else { throw mismatch }
        }
        if let existing = before[position] {
            guard !rent.createsPosition, rpc.sameAccount(existing, postPosition) else { throw mismatch }
        } else {
            guard entering, rent.createsPosition, try postPosition.decodedData().count == 216,
                  try VaultTransferPlanner.lamports(postPosition) == rent.position,
                  state.opened == 0 || state.opened == opened, state.updated == 0 || state.updated == opened
            else { throw mismatch }
        }
        return opened
    }
}
