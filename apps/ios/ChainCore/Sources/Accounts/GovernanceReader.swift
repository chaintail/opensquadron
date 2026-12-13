import Foundation

public enum LimitDiscovery: Sendable, Equatable {
    case complete
    case partial
    case unavailable
    case inconsistent
}

public struct VerifiedSpendingLimit: Sendable, Equatable, Identifiable {
    public let id: String
    public let account: SpendingLimitAccount
    public let vault: String
    public let decimals: UInt8?
    public let tokenProgram: String?
    public let lastReset: Int64
    public let clock: Int64?
    public let cap: UInt64
    public let remaining: UInt64

    public var mint: String { account.mint == DecodePrograms.system ? "SOL" : account.mint }
    public var period: SpendingLimitPeriod { Self.periods[Int(account.period)] }
    static let periods: [SpendingLimitPeriod] = [.oneTime, .day, .week, .month]

    /// Squads v4 checks strictly greater than the reset period on the next use.
    /// A month is 30 days, and a one-time budget never refills.
    public var resetAfter: Int64? {
        let seconds: Int64
        switch period {
        case .oneTime: return nil
        case .day: seconds = 86_400
        case .week: seconds = 604_800
        case .month: seconds = 2_592_000
        }
        return lastReset + seconds
    }

    public var refillsOnNextUse: Bool? {
        guard let resetAfter else { return false }
        guard let clock, clock >= lastReset else { return nil }
        return clock > resetAfter
    }

    /// The stored remaining balance is still shown separately when a reset is due.
    public var effectiveRemaining: UInt64? {
        refillsOnNextUse.map { $0 ? cap : remaining }
    }

    public func display(_ amount: UInt64) -> String {
        guard let decimals else { return "\(amount) raw units" }
        return VaultTransferAmount.format(amount, decimals: decimals)
    }

    var view: SpendingLimitView {
        get throws {
            SpendingLimitView(
                address: try Address(id), vaultIndex: Int64(account.vaultIndex), mint: try AssetMint(mint),
                amount: try U64(account.amount), remaining: try U64(account.remainingAmount), period: period,
                members: try account.members.map { try Address($0) },
                destinations: try account.destinations.map { try Address($0) }
            )
        }
    }
}

public struct VerifiedGovernance: Sendable, Equatable {
    public let multisig: String
    public let account: MultisigAccount
    public let slot: UInt64
    public let endpoints: [String]
    public let limits: [VerifiedSpendingLimit]
    public let discovery: LimitDiscovery

    public var voters: Int { account.members.filter { $0.permissions.canVote }.count }
    public var autonomous: Bool { account.configAuthority == DecodePrograms.system }
    public func canPropose(creator: String) -> Bool {
        autonomous && account.members.contains { member in
            member.key == creator && member.permissions.canInitiate &&
                (member.permissions.canVote || member.permissions.canExecute)
        }
    }

    func snapshot() throws -> SquadronSnapshot {
        let members = try account.members.map { row in
            let mask = row.permissions
            return Member(key: try Address(row.key), initiate: mask.canInitiate, vote: mask.canVote,
                          execute: mask.canExecute, label: nil, kind: mask.mask == 1 ? .agent : .human)
        }
        return SquadronSnapshot(
            multisig: try Address(multisig), createKey: try Address(account.createKey),
            configAuthority: autonomous ? nil : try Address(account.configAuthority),
            threshold: Int64(account.threshold), timeLockSec: Int64(account.timeLock),
            transactionIndex: try U64(account.transactionIndex), staleTransactionIndex: try U64(account.staleTransactionIndex),
            rentCollector: try account.rentCollector.map { try Address($0) },
            members: members, vaults: [], spendingLimits: try limits.map { try $0.view }, slot: Int64(slot)
        )
    }
}

public extension SquadsAccounts {
    static func decodeVerifiedSpendingLimit(_ account: RpcAccountInfo, multisig: String) throws -> SpendingLimitAccount {
        guard case .spendingLimit(let limit) = try decode(account, expectedType: .spendingLimit),
              limit.multisig == multisig else {
            throw AccountDecodeError.identityMismatch("Spending limit belongs to another squadron.")
        }
        let pda = try SquadsPda.spendingLimit(multisig: multisig, createKey: limit.createKey)
        guard pda.address == account.address, pda.bump == limit.bump,
              Int(limit.period) < VerifiedSpendingLimit.periods.count,
              let cap = UInt64(limit.amount), cap > 0, let left = UInt64(limit.remainingAmount), left <= cap,
              let reset = Int64(limit.lastReset), (0...ClockAgreement.maxSafeSignedInteger).contains(reset),
              !limit.members.isEmpty, Set(limit.members).count == limit.members.count else {
            throw AccountDecodeError.invalidConfiguration("Invalid spending limit identity or terms.")
        }
        return limit
    }
}

public struct GovernanceReader: Sendable {
    private let rpc: SolanaRpcClient
    public init(rpc: SolanaRpcClient) { self.rpc = rpc }

    /// Server-provided or user-entered addresses are lookup hints only. Even a missing
    /// hint cannot establish an empty list. Only two agreeing program scans can do so.
    public func read(
        multisig: String, hints: [String] = [], minContextSlot: UInt64? = nil
    ) async throws -> VerifiedGovernance {
        let first = try await rpc.readVerified([multisig], commitment: .confirmed, minContextSlot: minContextSlot)
        guard let info = first.accounts[0] else { throw VaultProposalError.vault }
        let squad = try SquadsAccounts.decodeVerifiedMultisig(info)
        let (a, b) = try await rpc.spendingLimitListings(multisig: multisig, minContextSlot: info.slot)
        let left = (a?.accounts ?? []).sorted { $0.address < $1.address }
        let right = (b?.accounts ?? []).sorted { $0.address < $1.address }
        var discovery: LimitDiscovery
        var minimum = info.slot
        if let a, let b {
            let gap = max(a.slot, b.slot) - min(a.slot, b.slot)
            discovery = gap <= ClockAgreement.maxSlotGap && left.count == right.count &&
                zip(left, right).allSatisfy({ rpc.sameAccount($0.0, $0.1) }) ? .complete : .inconsistent
            if discovery == .complete { minimum = max(a.slot, b.slot) }
        } else {
            discovery = a == nil && b == nil ? .unavailable : .partial
        }
        let listed = Set((left + right).map(\.address))
        let validHints = Set(hints.filter { (try? Base58.decodePublicKey($0)) != nil })
        let keys = listed.union(validHints).sorted()
        let advertised = Dictionary(uniqueKeysWithValues: left.map { ($0.address, $0) })
        var limits: [(String, SpendingLimitAccount)] = []
        for offset in stride(from: 0, to: keys.count, by: 99) {
            try Task.checkCancellation()
            let page = Array(keys.dropFirst(offset).prefix(99))
            do {
                let result = try await rpc.readVerified([multisig] + page, commitment: .confirmed, minContextSlot: minimum)
                guard rpc.sameAccount(info, result.accounts[0]) else { throw VaultProposalError.changed }
                for (key, account) in zip(page, result.accounts.dropFirst()) {
                    guard let account else {
                        if listed.contains(key) { discovery = .inconsistent }
                        continue
                    }
                    guard let limit = try? SquadsAccounts.decodeVerifiedSpendingLimit(account, multisig: multisig) else {
                        if listed.contains(key) { discovery = .inconsistent }
                        continue
                    }
                    if discovery == .complete && !rpc.sameAccount(advertised[key], account) { discovery = .inconsistent }
                    limits.append((key, limit))
                }
            } catch let error as VaultProposalError { throw error }
            catch {
                try Task.checkCancellation()
                discovery = .inconsistent
            }
        }
        let mints = Set(limits.map { $0.1.mint }).subtracting([DecodePrograms.system]).sorted()
        var precision: [String: (UInt8, String)] = [:]
        for offset in stride(from: 0, to: mints.count, by: 100) {
            let keys = Array(mints.dropFirst(offset).prefix(100))
            let read = try? await rpc.readVerified(keys, commitment: .confirmed, minContextSlot: minimum)
            try Task.checkCancellation()
            for mint in read?.accounts.compactMap({ $0 }) ?? [] {
                guard let count = try? VaultTransferPlanner.mintPrecision(mint).decimals else { continue }
                precision[mint.address] = (count, mint.owner)
            }
        }
        let clock: RpcClockRead? = limits.isEmpty ? nil : (try? await rpc.readClock(
            commitment: .confirmed, minContextSlot: minimum
        ))
        try Task.checkCancellation()
        let records = try limits.map { address, limit -> VerifiedSpendingLimit in
            guard let cap = UInt64(limit.amount), let left = UInt64(limit.remainingAmount),
                  let reset = Int64(limit.lastReset) else { throw VaultProposalError.changed }
            let vault = try SquadsPda.vault(multisig: multisig, index: limit.vaultIndex).address
            return VerifiedSpendingLimit(
                id: address, account: limit, vault: vault,
                decimals: limit.mint == DecodePrograms.system ? 9 : precision[limit.mint]?.0,
                tokenProgram: precision[limit.mint]?.1, lastReset: reset, clock: clock?.clock?.unixTimestamp,
                cap: cap, remaining: left
            )
        }
        return VerifiedGovernance(
            multisig: multisig, account: squad, slot: info.slot, endpoints: first.read.endpoints,
            limits: records, discovery: discovery
        )
    }
}
