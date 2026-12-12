import ChainCore
import SwiftUI

enum PolicyWording {
    static func permissions(_ value: StoredPermissions) -> String {
        let roles = [
            value.canInitiate ? "Propose" : nil, value.canVote ? "Vote" : nil, value.canExecute ? "Execute" : nil
        ].compactMap { $0 }
        return roles.isEmpty ? "No permissions" : roles.joined(separator: " · ")
    }

    static func period(_ value: SpendingLimitPeriod) -> String {
        switch value {
        case .oneTime: return "Never refills"
        case .day: return "Every 24 hours"
        case .week: return "Every 7 days"
        case .month: return "Every 30 days"
        }
    }

    static func delay(_ value: UInt32) -> String {
        guard value > 0 else { return "No delay" }
        let units: [(UInt32, String)] = [(86_400, "day"), (3_600, "hour"), (60, "minute"), (1, "second")]
        guard let (size, unit) = units.first(where: { value % $0.0 == 0 }) else { return "" }
        let count = value / size
        return "\(count) \(unit)" + (count == 1 ? "" : "s")
    }

    static func title(_ op: ConfigOp) -> String {
        switch op {
        case .addMember: return "Add member"
        case .removeMember: return "Remove member"
        case .changeThreshold: return "Change approval threshold"
        case .setTimeLock: return "Change time lock"
        case .setRentCollector: return "Change rent collector"
        case .addSpendingLimit: return "Create spending limit"
        case .removeSpendingLimit: return "Revoke spending limit"
        }
    }

    static func warnings(_ request: ConfigProposalRequest) -> [String] {
        let group = request.governance.account
        var result: [String] = []
        var consensus = false
        for action in request.actions {
            switch action {
            case .addMember(let member):
                consensus = true
                if member.permissions.mask == 7 && group.threshold == 1 {
                    result.append("This member could propose, approve and execute alone.")
                } else if member.permissions.mask == 1 {
                    result.append("This key can propose only. It cannot vote or execute.")
                }
            case .removeMember(let key):
                consensus = true
                if key == request.creator { result.append("You will lose your own membership and permissions.") }
                result.append("Review spending access again before execution. A new limit could still name this wallet.")
            case .changeThreshold(let threshold):
                consensus = true
                if threshold == 1 { result.append("One voter could approve a proposal.") }
                else if threshold < group.threshold { result.append("Fewer votes would be needed to approve a proposal.") }
            case .setTimeLock(let value):
                consensus = true
                if value < group.timeLock { result.append("Members will have less time to cancel after approval.") }
            case .setRentCollector(let wallet):
                result.append(wallet == nil ? "Disabling collection prevents reclaiming proposal account rent." :
                    "The new collector can receive rent from previously created proposal accounts.")
            case .addSpendingLimit(_, _, _, _, _, _, let destinations):
                result.append("Each listed wallet can spend from one shared budget without a proposal or time lock.")
                if destinations.isEmpty { result.append("Any destination can receive funds.") }
                if case .addLimit(let terms) = request.change, terms.amount > terms.balance.available {
                    result.append("The allowance exceeds the available balance. Future deposits can also be spent.")
                }
            case .removeSpendingLimit: break
            }
        }
        if !request.affectedLimits.isEmpty {
            result.append("Revoking a shared limit removes access for everyone listed on it.")
        }
        if consensus {
            result.append("Execution stops voting on existing proposals. Already approved vault actions may still execute.")
        }
        return result
    }
}

/// Both original grants and proposed grants spell out all independent authority.
struct SpendingTermsReview: View {
    let spenders: [String]
    let destinations: [String]
    let members: [StoredMember]

    var body: some View {
        ForEach(spenders, id: \.self) { key in
            let member = members.contains { $0.key == key }
            ReviewKey(member ? "Spender · member" : "Spender · outside this squadron", key)
        }
        if destinations.isEmpty {
            Label("Any destination", systemImage: "exclamationmark.triangle").font(.subheadline.weight(.medium))
        } else {
            ForEach(Array(destinations.enumerated()), id: \.offset) { _, key in ReviewKey("Allowed destination", key) }
        }
    }
}

struct ConfigurationReview: View {
    let review: ReviewedConfigProposal
    let walletName: String
    @Binding var acknowledged: Bool
    let confirm: () -> Void
    @Environment(\.proposalHandoffAllowed) private var handoffAllowed

    private var request: ConfigProposalRequest { review.request }
    private var squad: MultisigAccount { request.governance.account }

    var body: some View {
        List {
            Section {
                Text("Proposal #\(review.transactionIndex)").font(.title2.weight(.semibold))
                Text("Signing creates a proposal. Nothing changes until members approve and execute it.")
                    .font(.subheadline).foregroundStyle(TreasuryStyle.muted)
                ReviewKey("Squadron", request.multisig)
                LabeledContent("Approvals needed", value: "\(review.threshold) of \(request.governance.voters) voters")
                LabeledContent("Current time lock", value: PolicyWording.delay(review.timeLock))
            }
            ForEach(Array(review.decoded.actions.enumerated()), id: \.offset) { index, action in
                Section(PolicyWording.title(action.op)) {
                    actionRows(request.actions[index], decoded: action)
                }
            }
            costs
            verification
            Section {
                ForEach(PolicyWording.warnings(request), id: \.self) { warning in
                    Label(warning, systemImage: "exclamationmark.triangle")
                        .font(.subheadline).fixedSize(horizontal: false, vertical: true)
                }
                Toggle("I verified the changes and addresses", isOn: $acknowledged)
                    .frame(minHeight: TreasuryStyle.target).kitTestId("configuration-acknowledge")
            }
            Section {
                HoldToConfirm(
                    .propose, object: "proposal \(review.transactionIndex)", long: true,
                    done: "Checking transaction", testId: "configuration-hold", onConfirm: confirm
                )
                .disabled(!handoffAllowed || !acknowledged)
            }
            .listRowBackground(Color.clear)
        }
        .treasuryList()
    }

    @ViewBuilder
    private func actionRows(_ action: StoredConfigAction, decoded: DecodedActionConfig) -> some View {
        switch action {
        case .addMember(let member):
            ReviewKey("New wallet", member.key)
            Text(PolicyWording.permissions(member.permissions)).font(.headline)
            LabeledContent("Members", value: "\(squad.members.count) → \(squad.members.count + 1)")
        case .removeMember(let key):
            ReviewKey("Departing wallet", key)
            if let member = squad.members.first(where: { $0.key == key }) {
                Text("Remove access to " + PolicyWording.permissions(member.permissions))
            }
            LabeledContent("Members", value: "\(squad.members.count) → \(squad.members.count - 1)")
        case .setTimeLock(let value):
            LabeledContent("Before", value: PolicyWording.delay(squad.timeLock))
            LabeledContent("After", value: PolicyWording.delay(value))
            ReviewKey("New delay in seconds", String(value))
        case .changeThreshold:
            LabeledContent("Before", value: decoded.before)
            LabeledContent("After", value: decoded.after)
        case .setRentCollector(let address):
            ReviewKey("Before", squad.rentCollector ?? "Collection disabled")
            ReviewKey("After", address ?? "Collection disabled")
        case .addSpendingLimit:
            if case .addLimit(let terms) = request.change { grant(terms) }
        case .removeSpendingLimit(let key):
            if let limit = request.affectedLimits.first(where: { $0.id == key }) { revocation(limit) }
        }
    }

    @ViewBuilder private func grant(_ terms: NewSpendingLimit) -> some View {
        let asset = terms.balance
        let cap = VaultTransferAmount.format(terms.amount, decimals: asset.decimals)
        Text("\(cap) \(SendSelection.label(asset.mint))").font(.title2.weight(.semibold)).monospacedDigit()
        Text(PolicyWording.period(terms.period) + " · No expiry").font(.subheadline)
        ReviewKey("New limit account", terms.address)
        ReviewKey("Vault \(asset.vaultIndex)", asset.vault)
        if let program = asset.tokenProgram {
            ReviewKey("Mint", asset.mint)
            ReviewKey("Token program", program)
            ReviewKey("Vault token account", asset.source)
        }
        ReviewKey("Raw cap · \(asset.decimals) decimals", String(terms.amount))
        SpendingTermsReview(spenders: terms.members, destinations: terms.destinations, members: squad.members)
    }

    @ViewBuilder private func revocation(_ limit: VerifiedSpendingLimit) -> some View {
        Text("\(limit.display(limit.cap)) \(SendSelection.label(limit.mint))")
            .font(.headline).monospacedDigit()
        Text(PolicyWording.period(limit.period) + " → Revoked")
        ReviewKey("Limit account", limit.id)
        ReviewKey("Vault \(limit.account.vaultIndex)", limit.vault)
        if limit.mint != "SOL" { ReviewKey("Mint", limit.mint) }
        ReviewKey("Raw cap", limit.account.amount)
        ReviewKey("Stored remaining in raw units", limit.account.remainingAmount)
        SpendingTermsReview(spenders: limit.account.members, destinations: limit.account.destinations, members: squad.members)
    }

    private var costs: some View {
        Section {
            ReviewKey("Signing wallet · \(walletName)", request.creator)
            LabeledContent("Network fee", value: SendAmount.sol(review.feeLamports))
            LabeledContent("Transaction reserve", value: SendAmount.sol(review.transactionRentLamports))
            LabeledContent("Proposal reserve", value: SendAmount.sol(review.proposalRentLamports))
            LabeledContent("Total from wallet", value: SendAmount.sol(review.walletCostLamports)).fontWeight(.semibold)
        } header: { Text("Proposal costs") } footer: { Text("Execution costs are separate.") }
    }

    private var verification: some View {
        Section {
            Label("Creation simulated on both providers", systemImage: "checkmark.shield.fill")
                .foregroundStyle(TreasuryStyle.accent)
            DisclosureGroup("Verification details") {
                ForEach(review.blockhash.endpoints, id: \.self) { url in
                    ReviewKey("Provider", URL(string: url)?.host ?? "Verified provider")
                }
                ReviewKey("Verified slot", String(review.slot))
                ReviewKey("Last valid block height", String(review.blockhash.lastValidBlockHeight))
                ReviewKey("Transaction account", review.transactionAddress)
                ReviewKey("Proposal account", review.proposalAddress)
                if let bytes = try? ByteCodec.hexDecode(review.transaction.messageHex) {
                    ReviewKey("Wallet message SHA-256", ByteCodec.sha256Hex(bytes))
                }
            }
            .frame(minHeight: TreasuryStyle.target)
        }
    }
}
