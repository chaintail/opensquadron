import ChainCore
import SwiftUI

struct PolicyEditor: View {
    let draft: PolicyDraft
    let overview: SquadronOverview?
    let finish: (NativeProposalOutcome) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var review: PolicyReview?
    @State private var outcome: NativeProposalOutcome?
    @State private var issue: String?

    var body: some View {
        NavigationStack {
            Group {
                if case .addLimit = draft.edit {
                    NewLimitForm(draft: draft, overview: overview, submit: submit)
                } else {
                    RuleForm(draft: draft, snapshot: overview?.snapshot, submit: submit)
                }
            }
            .navigationTitle(draft.edit.title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
            }
            .alert("Check the change", isPresented: Binding(
                get: { issue != nil }, set: { if !$0 { issue = nil } }
            )) { Button("OK", role: .cancel) {} } message: { Text(issue ?? "") }
        }
        .tint(TreasuryStyle.accent)
        .sheet(item: $review, onDismiss: {
            if let outcome {
                switch outcome {
                case .submitted, .pending: finish(outcome)
                case .failed, .cancelled: break
                }
            }
        }) { item in
            NativeProposalReview(configuration: item.request) { outcome = $0 }
        }
    }

    private func submit(_ change: GovernanceChange) {
        do {
            let request = try ConfigProposalRequest(governance: draft.governance, creator: draft.creator, change: change)
            outcome = nil
            review = PolicyReview(request: request)
        } catch {
            issue = ProposalCreationSession.explain(error)
        }
    }
}

struct PolicyReviewButton: View {
    let ready: Bool
    let action: () -> Void
    @Environment(\.proposalHandoffAllowed) private var allowed

    var body: some View {
        Section {
            Button(action: action) {
                Text("Review proposal")
                    .font(.headline).foregroundStyle(.white)
                    .frame(maxWidth: .infinity, minHeight: TreasuryStyle.target)
            }
            .buttonStyle(.borderedProminent)
            .tint(TreasuryStyle.solid)
            .disabled(!ready || !allowed)
            .keyboardShortcut(.defaultAction)
            .kitTestId("policy-review")
        } footer: {
            Text("Verify the accounts, fees and exact changes before opening your wallet.")
        }
        .listRowBackground(Color.clear)
    }
}

struct PolicyAddressEntry: View {
    let multisig: String
    let snapshot: SquadronSnapshot?
    @Binding var address: String
    @FocusState.Binding var focused: Bool
    @State private var scanFailed = false
    @State private var contacts = false
    @State private var scanning = false

    var body: some View {
        TextField("Wallet address", text: $address, axis: .vertical)
            .font(.body.monospaced()).textInputAutocapitalization(.never).autocorrectionDisabled()
            .focused($focused).frame(minHeight: TreasuryStyle.target)
            .onChange(of: address) { _ in if !address.isEmpty { scanFailed = false } }
            .kitTestId("policy-address")
        KitFlow(spacing: TreasuryStyle.section, rowSpacing: TreasuryStyle.gap) {
            Button { focused = false; contacts = true } label: {
                Label("Contacts", systemImage: "person.2").frame(minHeight: TreasuryStyle.target)
            }
            Button { focused = false; scanning = true } label: {
                Label("Scan", systemImage: "qrcode.viewfinder").frame(minHeight: TreasuryStyle.target)
            }
        }
        .buttonStyle(.borderless)
        .sheet(isPresented: $contacts) {
            NavigationStack {
                SendContactList(multisig: multisig, snapshot: snapshot, picking: true) { address = $0.address }
            }
        }
        .sheet(isPresented: $scanning) {
            QRScannerSheet(title: "Scan wallet") { value in
                scanning = false
                address = SendContact.scannedAddress(value) ?? ""
                scanFailed = address.isEmpty
            } onClose: { scanning = false }
        }
        if scanFailed || (!address.isEmpty && !SendContact.validAddress(address.trimmingCharacters(in: .whitespacesAndNewlines))) {
            Text("Use a Solana wallet address without payment details.").font(.footnote).foregroundStyle(TreasuryStyle.muted)
        }
    }
}

private struct RuleForm: View {
    let draft: PolicyDraft
    let snapshot: SquadronSnapshot?
    let submit: (GovernanceChange) -> Void

    @State private var address = ""
    @State private var propose = false
    @State private var vote = true
    @State private var execute = false
    @State private var disableCollection = false
    @State private var threshold: String
    @State private var duration: String
    @State private var multiplier: UInt32
    @FocusState private var numeric: Bool
    @FocusState private var addressInput: Bool

    init(draft: PolicyDraft, snapshot: SquadronSnapshot?, submit: @escaping (GovernanceChange) -> Void) {
        self.draft = draft
        self.snapshot = snapshot
        self.submit = submit
        let group = draft.governance.account
        _threshold = State(initialValue: String(group.threshold))
        let seconds = group.timeLock
        let scale: UInt32 = seconds == 0 ? 3_600 : [86_400, 3_600, 60, 1].first { seconds % $0 == 0 } ?? 1
        _duration = State(initialValue: String(seconds / scale))
        _multiplier = State(initialValue: scale)
    }

    private var group: VerifiedGovernance { draft.governance }
    private var key: String { address.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var mask: UInt8 { (propose ? 1 : 0) | (vote ? 2 : 0) | (execute ? 4 : 0) }
    private var voters: Int {
        if case .removeMember(let member) = draft.edit, member.permissions.canVote { return group.voters - 1 }
        return group.voters
    }
    private var count: UInt16? { PolicyAccess.threshold(threshold, voters: voters) }
    private var delay: UInt32? { PolicyAccess.delay(duration, multiplier: multiplier) }

    private var change: GovernanceChange? {
        switch draft.edit {
        case .addMember:
            guard SendContact.validAddress(key), !group.account.members.contains(where: { $0.key == key }), mask > 0 else { return nil }
            return .addMember(StoredMember(key: key, permissions: StoredPermissions(mask: mask)))
        case .removeMember(let member):
            guard let count, removalIssue(member) == nil else { return nil }
            return .removeMember(member.key, threshold: count)
        case .threshold:
            guard let count, count != group.account.threshold else { return nil }
            return .changeThreshold(count)
        case .timeLock:
            guard let delay, delay != group.account.timeLock else { return nil }
            return .setTimeLock(delay)
        case .collector:
            if disableCollection { return group.account.rentCollector == nil ? nil : .setRentCollector(nil) }
            guard SendContact.validAddress(key), key != group.account.rentCollector else { return nil }
            return .setRentCollector(key)
        case .revoke(let limit): return .removeLimit(limit.id)
        case .addLimit: return nil
        }
    }

    var body: some View {
        Form {
            switch draft.edit {
            case .addMember: newMember
            case .removeMember(let member): remove(member)
            case .threshold: approvals
            case .timeLock: delaySection
            case .collector: collector
            case .revoke(let limit): revoke(limit)
            case .addLimit: EmptyView()
            }
            PolicyReviewButton(ready: change != nil) {
                if let change { submit(change) }
            }
        }
        .treasuryList().scrollDismissesKeyboard(.interactively)
        .toolbar {
            ToolbarItemGroup(placement: .keyboard) {
                Spacer()
                Button("Done") { numeric = false; addressInput = false }
            }
        }
    }

    private var newMember: some View {
        Group {
            Section {
                PolicyAddressEntry(multisig: group.multisig, snapshot: snapshot, address: $address, focused: $addressInput)
                if group.account.members.contains(where: { $0.key == key }) {
                    Text("This wallet is already a member.").font(.subheadline)
                }
            } header: { Text("Member wallet") }
            Section {
                Toggle("Propose requests", isOn: $propose)
                Toggle("Vote on proposals", isOn: $vote)
                Toggle("Execute approved proposals", isOn: $execute)
            } header: { Text("Permissions") } footer: {
                if mask == 0 { Text(GovernanceError.permission.localizedDescription) }
                else if mask == 1 { Text("Propose-only access can be used for automation. This key cannot vote or execute.") }
                else if vote { Text("The new member joins the voting group. The approval threshold stays at \(group.account.threshold).") }
            }
        }
    }

    private func removalIssue(_ member: StoredMember) -> String? {
        do {
            _ = try ConfigProposalRequest(
                governance: group, creator: draft.creator,
                change: .removeMember(member.key, threshold: count ?? group.account.threshold)
            )
            return nil
        } catch { return ProposalCreationSession.explain(error) }
    }

    @ViewBuilder private func remove(_ member: StoredMember) -> some View {
        let affected = PolicyAccess.limits(group, for: member.key)
        Section {
            ReviewKey("Departing member", member.key)
            Text(PolicyWording.permissions(member.permissions))
            if member.key == draft.creator {
                Label("You will lose your own access.", systemImage: "exclamationmark.triangle")
            }
            if let issue = removalIssue(member) {
                Label(issue, systemImage: "exclamationmark.triangle").font(.subheadline)
            }
        }
        if !affected.isEmpty {
            Section {
                Text("The same proposal closes every limit naming this wallet, including shared limits.")
                ForEach(affected) { item in
                    ReviewKey("Vault \(item.account.vaultIndex) · \(SendSelection.label(item.mint))", item.id)
                }
            } header: { Text("Spending access to revoke") }
        }
        approvals
    }

    private var approvals: some View {
        Section {
            LabeledContent("Current threshold", value: "\(group.account.threshold) of \(group.voters)")
            LabeledContent("Voters after change", value: String(voters))
            TextField("Approvals required", text: $threshold)
                .keyboardType(.numberPad).focused($numeric).frame(minHeight: TreasuryStyle.target)
                .kitTestId("policy-threshold")
        } header: { Text("Required approvals") } footer: {
            if voters == 0 { Text("Keep at least one voter.") }
            else if count == nil { Text("Enter a whole number from 1 to \(voters).") }
            else if count == 1 { Text("A single voter could approve any proposal.") }
            else if count.map(Int.init) == voters { Text("Every voter must approve. One unavailable wallet could block a decision.") }
        }
    }

    private var delaySection: some View {
        Section {
            LabeledContent("Current", value: PolicyWording.delay(group.account.timeLock))
            TextField("New delay", text: $duration)
                .keyboardType(.numberPad).focused($numeric).frame(minHeight: TreasuryStyle.target)
                .kitTestId("policy-delay")
            Picker("Unit", selection: $multiplier) {
                Text("Days").tag(UInt32(86_400))
                Text("Hours").tag(UInt32(3_600))
                Text("Minutes").tag(UInt32(60))
                Text("Seconds").tag(UInt32(1))
            }
            if let delay { LabeledContent("New delay", value: PolicyWording.delay(delay)) }
        } footer: {
            Text("The time lock begins after approval. Enter 0 for no delay or a whole number up to 90 days.")
        }
    }

    private var collector: some View {
        Section {
            ReviewKey("Current collector", group.account.rentCollector ?? "Disabled")
            if group.account.rentCollector != nil {
                Toggle("Disable rent collection", isOn: $disableCollection)
            }
            if !disableCollection {
                PolicyAddressEntry(multisig: group.multisig, snapshot: snapshot, address: $address, focused: $addressInput)
            }
        } footer: {
            Text("After execution the collector can receive rent from closed proposal and transaction accounts. Turning collection off prevents reclaiming that rent.")
        }
    }

    private func revoke(_ item: VerifiedSpendingLimit) -> some View {
        Section {
            Text("\(item.display(item.cap)) \(SendSelection.label(item.mint))").font(.title2.weight(.semibold))
            ReviewKey("Limit account", item.id)
            ReviewKey("Vault \(item.account.vaultIndex)", item.vault)
            if item.mint != "SOL" { ReviewKey("Mint", item.mint) }
            SpendingTermsReview(spenders: item.account.members, destinations: item.account.destinations, members: group.account.members)
        } footer: {
            Text("All listed spenders lose this allowance when members approve and execute the proposal.")
        }
    }
}
