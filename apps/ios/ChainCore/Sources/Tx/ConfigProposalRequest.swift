import Foundation

/// createKey is a public seed. It is never a signer and has no associated private key.
public struct NewSpendingLimit: Sendable, Equatable {
    public let balance: VaultTransferBalance
    public let amount: UInt64
    public let period: SpendingLimitPeriod
    public let members: [String]
    public let destinations: [String]
    public let createKey: String
    public let address: String

    public init(
        balance: VaultTransferBalance, amount: String, period: SpendingLimitPeriod,
        members: [String], destinations: [String]
    ) throws {
        let key = Base58.encode(Data((0..<32).map { _ in UInt8.random(in: .min ... .max) }))
        self.createKey = key
        self.address = try SquadsPda.spendingLimit(multisig: balance.multisig, createKey: key).address
        self.balance = balance
        self.period = period
        self.amount = try VaultTransferAmount.parse(amount, decimals: balance.decimals)
        self.members = members
        self.destinations = destinations
    }
}

public enum GovernanceChange: Sendable, Equatable {
    case addMember(StoredMember)
    case removeMember(String, threshold: UInt16)
    case changeThreshold(UInt16)
    case setTimeLock(UInt32)
    case setRentCollector(String?)
    case addLimit(NewSpendingLimit)
    case removeLimit(String)
}

public enum GovernanceError: Error, LocalizedError, Equatable, Sendable {
    case authority, member, permission, threshold, noProposer, noExecutor, timeLock
    case unchanged, incomplete, missingLimit, beneficiary, destination, recipient

    public var errorDescription: String? {
        switch self {
        case .authority: return "Only the configuration authority can change this squadron."
        case .member: return "Choose a valid wallet and check the current members."
        case .permission: return "Select at least one permission."
        case .threshold: return "Choose at least one approval and no more than the remaining voters."
        case .noProposer: return "Keep at least one proposer who can also vote or execute."
        case .noExecutor: return "Keep at least one member who can execute proposals."
        case .timeLock: return "The time lock cannot exceed 90 days."
        case .unchanged: return "Choose a different value."
        case .incomplete: return "Both providers must agree on all spending limits before removing a member."
        case .missingLimit: return "Refresh spending limits and select a verified limit."
        case .beneficiary: return "Choose a distinct member wallet for each spender. Propose-only keys cannot spend here."
        case .destination: return "Choose distinct destination wallets outside this vault."
        case .recipient: return "Choose a wallet address for rent refunds."
        }
    }
}

/// Derive the exact actions before the review, including revocation of each limit
/// a departing member could still use. A shared limit is closed for everyone.
public struct ConfigProposalRequest: Sendable, Equatable {
    public let governance: VerifiedGovernance
    public let creator: String
    public let change: GovernanceChange
    public let actions: [StoredConfigAction]

    public init(governance: VerifiedGovernance, creator: String, change: GovernanceChange) throws {
        guard governance.autonomous else { throw GovernanceError.authority }
        guard governance.canPropose(creator: creator), try SquadsPda.isOnCurve(address: creator)
        else { throw VaultProposalError.member }
        self.governance = governance
        self.creator = creator
        self.change = change
        self.actions = try Self.actions(change, governance)
    }

    public var multisig: String { governance.multisig }

    public var affectedLimits: [VerifiedSpendingLimit] {
        let affected = Set(actions.compactMap { action -> String? in
            if case .removeSpendingLimit(let address) = action { return address }
            return nil
        })
        return governance.limits.filter { affected.contains($0.id) }
    }

    static func actions(_ change: GovernanceChange, _ state: VerifiedGovernance) throws -> [StoredConfigAction] {
        let group = state.account
        switch change {
        case .addMember(let member):
            guard group.members.count < Int(UInt16.max), !group.members.contains(where: { $0.key == member.key }),
                  member.key != DecodePrograms.system, try SquadsPda.isOnCurve(address: member.key)
            else { throw GovernanceError.member }
            guard (1...7).contains(member.permissions.mask) else { throw GovernanceError.permission }
            return [.addMember(newMember: member)]
        case .removeMember(let key, let threshold):
            guard state.discovery == .complete else { throw GovernanceError.incomplete }
            let others = group.members.filter { $0.key != key }
            guard others.count < group.members.count else { throw GovernanceError.member }
            guard others.contains(where: { state.canPropose(creator: $0.key) }) else { throw GovernanceError.noProposer }
            guard others.contains(where: { $0.permissions.canExecute }) else { throw GovernanceError.noExecutor }
            guard threshold > 0, threshold <= others.filter({ $0.permissions.canVote }).count
            else { throw GovernanceError.threshold }
            // Keep each intermediate state valid for members reviewing this atomic
            // change. Revoke independent access before dropping membership.
            var actions: [StoredConfigAction] = []
            for limit in state.limits where limit.account.members.contains(key) {
                actions.append(.removeSpendingLimit(spendingLimit: limit.id))
            }
            if threshold != group.threshold { actions.append(.changeThreshold(newThreshold: threshold)) }
            actions.append(.removeMember(oldMember: key))
            return actions
        case .changeThreshold(let value):
            guard value > 0, value <= state.voters else { throw GovernanceError.threshold }
            guard value != group.threshold else { throw GovernanceError.unchanged }
            return [.changeThreshold(newThreshold: value)]
        case .setTimeLock(let seconds):
            guard seconds <= 7_776_000 else { throw GovernanceError.timeLock }
            guard seconds != group.timeLock else { throw GovernanceError.unchanged }
            return [.setTimeLock(newTimeLock: seconds)]
        case .setRentCollector(let key):
            if let key {
                guard key != DecodePrograms.system, try SquadsPda.isOnCurve(address: key)
                else { throw GovernanceError.recipient }
            }
            guard key != group.rentCollector else { throw GovernanceError.unchanged }
            return [.setRentCollector(newRentCollector: key)]
        case .addLimit(let terms):
            return [try limitAction(terms, state)]
        case .removeLimit(let address):
            guard state.limits.contains(where: { $0.id == address }) else { throw GovernanceError.missingLimit }
            return [.removeSpendingLimit(spendingLimit: address)]
        }
    }

    private static func limitAction(_ terms: NewSpendingLimit, _ state: VerifiedGovernance) throws -> StoredConfigAction {
        let balance = terms.balance
        guard balance.multisig == state.multisig, !state.limits.contains(where: { $0.id == terms.address }),
              let period = VerifiedSpendingLimit.periods.firstIndex(of: terms.period)
        else { throw VaultProposalError.changed }
        guard !terms.members.isEmpty, Set(terms.members).count == terms.members.count,
              try terms.members.allSatisfy({ key in
                  try SquadsPda.isOnCurve(address: key) &&
                      state.account.members.contains { $0.key == key && $0.permissions.mask > 1 }
              }) else { throw GovernanceError.beneficiary }
        let excluded = [state.multisig, balance.vault, balance.source, balance.mint, DecodePrograms.system]
        guard Set(terms.destinations).count == terms.destinations.count,
              try terms.destinations.allSatisfy({ try SquadsPda.isOnCurve(address: $0) && !excluded.contains($0) })
        else { throw GovernanceError.destination }
        return .addSpendingLimit(
            createKey: terms.createKey, vaultIndex: balance.vaultIndex,
            mint: balance.mint == "SOL" ? DecodePrograms.system : balance.mint,
            amount: String(terms.amount), period: UInt8(period),
            members: terms.members, destinations: terms.destinations
        )
    }
}
