import Foundation

/// Some providers accept at most ten keys in getMultipleAccounts. Keep all
/// accounts whose balances change, their mints and the vault together. Check
/// auxiliary addresses (such as owners) first, with the same provider pair
/// and overlapping accounts. This is not a single atomic bank observation.
struct VaultPaymentAccounts {
    let accounts: [String: RpcAccountInfo]
    let endpoints: [String]

    static func read(
        rpc: SolanaRpcClient, keys: Set<String>, spending: Set<String>, anchors: Set<String>,
        minimum: UInt64? = nil
    ) async throws -> Self {
        let protected = spending.union(anchors)
        guard protected.isSubset(of: keys) else { throw VaultProposalError.changed }
        let extra = keys.subtracting(protected).union(anchors)
        // Retain the original atomic read for small lists and for imported
        // messages whose value-moving accounts cannot fit in one small group.
        let separate = keys.count > 10 && !anchors.isEmpty && protected.count <= 10 && extra.count <= 10
        func index(_ result: VerifiedReadResult, keys: Set<String>) throws -> [String: RpcAccountInfo] {
            guard result.read.match, result.accounts.count == keys.count,
                  result.read.accounts.map(\.address) == keys.sorted() else { throw VaultProposalError.changed }
            var rows: [String: RpcAccountInfo] = [:]
            for (info, digest) in zip(result.accounts, result.read.accounts) {
                if let info {
                    guard info.address == digest.address, info.slot == digest.slot else { throw VaultProposalError.changed }
                    rows[info.address] = info
                }
            }
            return rows
        }
        var rows: [String: RpcAccountInfo] = [:]
        var floor = minimum
        var endpoints: [String]?
        if separate {
            let first = try await rpc.readVerified(extra.sorted(), commitment: .confirmed, minContextSlot: minimum)
            rows = try index(first, keys: extra)
            guard let slot = first.read.accounts.map(\.slot).max() else { throw VaultProposalError.changed }
            endpoints = first.read.endpoints
            floor = slot
            try Task.checkCancellation()
        }
        let mainKeys = separate ? protected : keys
        let result = try await rpc.readVerified(mainKeys.sorted(), commitment: .confirmed, minContextSlot: floor)
        let current = try index(result, keys: mainKeys)
        if separate {
            guard result.read.endpoints == endpoints, let floor,
                  let slot = result.read.accounts.map(\.slot).max(), slot >= floor,
                  slot - floor <= BlockhashExpiry.nonAtomicSlotJitter else { throw VaultProposalError.changed }
            for key in anchors {
                guard rpc.sameAccount(rows[key], current[key]) else { throw VaultProposalError.changed }
            }
        }
        rows.merge(current) { _, fresh in fresh }
        return Self(accounts: rows, endpoints: result.read.endpoints)
    }
}
