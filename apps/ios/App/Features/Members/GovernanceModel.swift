import ChainCore
import Foundation
import SwiftUI

enum PolicyPage: String { case members, limits }

enum PolicyEdit {
    case addMember
    case removeMember(StoredMember)
    case threshold
    case timeLock
    case collector
    case addLimit
    case revoke(VerifiedSpendingLimit)

    var title: String {
        switch self {
        case .addMember: return "Add member"
        case .removeMember: return "Remove member"
        case .threshold: return "Approval threshold"
        case .timeLock: return "Time lock"
        case .collector: return "Rent collector"
        case .addLimit: return "New spending limit"
        case .revoke: return "Revoke limit"
        }
    }
}

struct PolicyDraft: Identifiable {
    let id = UUID()
    let edit: PolicyEdit
    let governance: VerifiedGovernance
    let creator: String
}

struct PolicyReview: Identifiable {
    let id = UUID()
    let request: ConfigProposalRequest
}

enum PolicyAccess {
    static func proposer(_ mode: IdentityMode, in group: VerifiedGovernance) -> String? {
        guard case .wallet(_, let key) = mode, group.canPropose(creator: key) else { return nil }
        return key
    }

    static func note(_ mode: IdentityMode, in group: VerifiedGovernance) -> String? {
        guard group.autonomous else { return "Only the configuration authority can change these rules." }
        switch mode {
        case .none: return "Connect a member wallet to propose changes."
        case .watch: return "Watch only. Connect a member wallet to propose changes."
        case .wallet(_, let key):
            guard let member = group.account.members.first(where: { $0.key == key }) else {
                return "Your connected wallet isn’t a member."
            }
            if member.permissions.mask == 1 {
                return "A propose-only key cannot change policy from this app."
            }
            return member.permissions.canInitiate ? nil : "Your connected wallet cannot propose changes."
        }
    }

    static func warnings(_ group: VerifiedGovernance) -> [String] {
        let rules = group.account
        let members = rules.members
        var warnings: [String] = []
        if group.autonomous && !members.contains(where: { group.canPropose(creator: $0.key) }) {
            warnings.append("No member can propose a policy change from this app.")
        }
        if !members.contains(where: { $0.permissions.canExecute }) {
            warnings.append("No member can execute an approved proposal.")
        }
        if group.voters == Int(rules.threshold) {
            warnings.append("Every voter must approve. Losing one voting key can block new decisions.")
        }
        if rules.threshold == 1 && members.contains(where: { $0.permissions.mask == 7 }) {
            warnings.append("A full-access member can propose, approve and execute alone.")
        }
        return warnings
    }

    static func status(_ discovery: LimitDiscovery) -> String? {
        switch discovery {
        case .complete: return nil
        case .partial: return "Only one provider could list limits. Other spending access may exist."
        case .unavailable: return "Neither provider could list limits. Other spending access may exist."
        case .inconsistent: return "The full list could not be verified. Only individually verified limits are shown."
        }
    }

    static func role(of key: String, mode: IdentityMode) -> String? {
        guard mode.key == key else { return nil }
        switch mode {
        case .wallet: return "Your wallet"
        case .watch: return "Watching"
        default: return nil
        }
    }

    static func limits(_ group: VerifiedGovernance, for key: String) -> [VerifiedSpendingLimit] {
        group.limits.filter { $0.account.members.contains(key) }
    }

    static func threshold(_ text: String, voters: Int) -> UInt16? {
        guard let n = UInt16(text), String(n) == text, n > 0, n <= voters else { return nil }
        return n
    }

    static func delay(_ text: String, multiplier: UInt32) -> UInt32? {
        guard let n = UInt32(text), String(n) == text, [1, 60, 3_600, 86_400].contains(multiplier),
              n <= 7_776_000 / multiplier else { return nil }
        return n * multiplier
    }

    static func timestamp(_ unix: Int64) -> String {
        Date(timeIntervalSince1970: TimeInterval(unix)).formatted(date: .abbreviated, time: .standard)
    }
}

@MainActor
final class GovernanceModel: ObservableObject {
    @Published private(set) var group: VerifiedGovernance?
    @Published private(set) var issue: String?
    @Published private(set) var loading = false
    private var generation = UUID()
    private var target: TreasuryTarget?

    func load(
        target: TreasuryTarget, settings: AppSettings, hints: [String], transport: (any RpcTransport)? = nil
    ) async {
        let token = UUID()
        generation = token
        if self.target != target { group = nil }
        self.target = target
        issue = nil
        loading = true
        defer { if generation == token { loading = false } }
        do {
            guard target == TreasuryTarget(target.multisig, settings: settings) else { throw VaultProposalError.changed }
            let rpc = try LiveChainComposition.makeRpcClient(settings: settings, transport: transport)
            let verified = try await GovernanceReader(rpc: rpc).read(
                multisig: target.multisig, hints: hints, minContextSlot: group?.slot
            )
            guard generation == token, !Task.isCancelled else { return }
            group = verified
        } catch {
            guard generation == token, !Task.isCancelled else { return }
            group = nil
            if let config = error as? LiveCompositionError { issue = config.localizedDescription }
            else if error is VerificationMismatchError { issue = "The two providers disagree about this squadron." }
            else { issue = "Unable to verify this squadron. Check both providers and try again." }
        }
    }
}
