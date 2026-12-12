import ChainCore
import SwiftUI

struct RegistrationRoster: View {
    @Binding var draft: RegistrationDraft
    let notice: String?
    let proceed: () -> Void
    @State private var selected: RegistrationMember?
    @State private var scanning = false
    @State private var problem: String?
    @FocusState private var entering: Bool

    private var cannotContinue: String? {
        do { try draft.checkMembers(); return nil }
        catch { return error.localizedDescription }
    }

    var body: some View {
        List {
            Section {
                RegistrationStep(
                    number: 1, title: "Choose your team",
                    detail: "Each member uses their own wallet. Tap a member to set what they can do."
                )
                if let notice { RegistrationNotice(text: notice) }
            }
            Section {
                TextField("Squadron name (optional)", text: $draft.name)
                    .frame(minHeight: TreasuryStyle.target)
                    .kitTestId("create-name")
            } footer: { Text("Only this device keeps the name.") }
            Section {
                ForEach(draft.members) { member in
                    Button {
                        entering = false
                        selected = member
                    } label: {
                        VStack(alignment: .leading, spacing: TreasuryStyle.gap) {
                            HStack {
                                Label(member.key == draft.creator ? "Your wallet" : KitTime.shortKey(member.key),
                                      systemImage: member.key == draft.creator ? "wallet.pass" : "person")
                                    .font(.headline)
                                Spacer()
                                Image(systemName: "chevron.right").font(.footnote).accessibilityHidden(true)
                            }
                            Text(RegistrationMember.roles(member.permissions))
                                .font(.subheadline).foregroundStyle(TreasuryStyle.muted)
                            Text(member.key).font(.footnote.monospaced()).foregroundStyle(.primary)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        .multilineTextAlignment(.leading)
                        .padding(.vertical, TreasuryStyle.gap)
                        .contentShape(Rectangle())
                    }
                    .accessibilityHint("Review this wallet address and change its roles.")
                    .kitTestId(member.key == draft.creator ? "create-self" : "create-member")
                }
            } header: {
                Text("Members · \(draft.members.count) of \(SquadronCreationRequest.maximumMembers)")
            } footer: {
                Text("The app checks that each address can represent a signing key. Confirm the full address with its owner.")
            }
            if draft.members.count < SquadronCreationRequest.maximumMembers { addressEntry }
            Section {
                if let cannotContinue { RegistrationNotice(text: cannotContinue) }
                if draft.members.count == 1 {
                    Text("You’re the only member. Add another wallet to share control.")
                        .font(.subheadline).foregroundStyle(TreasuryStyle.muted)
                }
                RegistrationButton(
                    title: draft.members.count == 1 ? "Continue with just my wallet" : "Set approval rules",
                    symbol: "arrow.right"
                ) {
                    entering = false
                    proceed()
                }
                .disabled(cannotContinue != nil)
                .kitTestId("create-members-next")
            }
        }
        .treasuryList()
        .scrollDismissesKeyboard(.interactively)
        .sheet(item: $selected) { member in
            RegistrationRoleEditor(
                member: member, isCreator: member.key == draft.creator,
                save: { try draft.update($0) }, remove: { try draft.remove($0) }
            )
        }
        .sheet(isPresented: $scanning) {
            QRScannerSheet(title: "Scan member wallet") { value in
                scanning = false
                guard let key = SendContact.scannedAddress(value) else {
                    problem = "Scan a single wallet address without payment details."
                    return
                }
                append(key)
            } onClose: { scanning = false }
        }
    }

    private var addressEntry: some View {
        Section {
            TextField("One wallet address per line", text: $draft.pendingAddresses, axis: .vertical)
                .font(.body.monospaced())
                .lineLimit(2...6)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .focused($entering)
                .onChange(of: draft.pendingAddresses) { _ in problem = nil }
                .kitTestId("create-addresses")
            KitFlow(spacing: TreasuryStyle.section, rowSpacing: TreasuryStyle.gap) {
                PasteButton(payloadType: String.self) { strings in append(strings.joined(separator: "\n")) }
                    .accessibilityLabel("Paste wallet addresses")
                Button { entering = false; scanning = true } label: {
                    Label("Scan", systemImage: "qrcode.viewfinder").frame(minHeight: TreasuryStyle.target)
                }
                if draft.hasInput {
                    Button("Clear") { draft.pendingAddresses = "" }.frame(minHeight: TreasuryStyle.target)
                }
            }
            .buttonStyle(.borderless)
            if let problem { RegistrationNotice(text: problem) }
            Button {
                do {
                    try draft.addMembers()
                    entering = false
                    problem = nil
                } catch { problem = error.localizedDescription }
            } label: {
                Label("Add to team", systemImage: "person.badge.plus").frame(minHeight: TreasuryStyle.target)
            }
            .disabled(!draft.hasInput)
            .kitTestId("create-add-members")
        } header: { Text("Add members") }
        footer: { Text("New members can propose, vote and execute. You can change each role before signing.") }
    }

    private func append(_ text: String) {
        let addition = (draft.hasInput ? "\n" : "") + text
        guard draft.pendingAddresses.utf8.count + addition.utf8.count <= 4_096 else {
            problem = RegistrationInputError.limit.localizedDescription
            return
        }
        draft.pendingAddresses += addition
    }
}

private struct RegistrationRoleEditor: View {
    @State private var member: RegistrationMember
    let isCreator: Bool
    let save: (RegistrationMember) throws -> Void
    let remove: (RegistrationMember) throws -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var removing = false
    @State private var issue: String?

    init(
        member: RegistrationMember, isCreator: Bool,
        save: @escaping (RegistrationMember) throws -> Void, remove: @escaping (RegistrationMember) throws -> Void
    ) {
        _member = State(initialValue: member)
        self.isCreator = isCreator
        self.save = save
        self.remove = remove
    }

    var body: some View {
        NavigationStack {
            List {
                Section { ReviewKey(isCreator ? "Your wallet" : "Member wallet", member.key) }
                Section {
                    Toggle(isOn: $member.propose) { role("Propose", "Create transfers and changes for a vote.") }
                    Toggle(isOn: $member.vote) { role("Vote", "Approve, reject or cancel a proposal.") }
                    Toggle(isOn: $member.execute) { role("Execute", "Carry out approved proposals after the delay.") }
                    if member.permissions.mask == 0 { RegistrationNotice(text: "Keep at least one role.") }
                } header: { Text("Permissions") }
                footer: {
                    if isCreator { Text("The connected wallet stays on the team and pays for creation.") }
                }
                if let issue { RegistrationNotice(text: issue) }
                if !isCreator {
                    Button("Remove member", role: .destructive) { removing = true }
                        .frame(minHeight: TreasuryStyle.target)
                        .confirmationDialog("Remove this wallet?", isPresented: $removing) {
                            Button("Remove member", role: .destructive) { apply(remove) }
                            Button("Keep member", role: .cancel) {}
                        }
                }
            }
            .treasuryList()
            .navigationTitle("Member roles")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("Save") { apply(save) }.disabled(member.permissions.mask == 0)
                }
            }
        }
    }

    private func role(_ name: String, _ detail: String) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(name).font(.body.weight(.medium))
            Text(detail).font(.subheadline).foregroundStyle(TreasuryStyle.muted)
        }
        .fixedSize(horizontal: false, vertical: true)
        .frame(minHeight: TreasuryStyle.target)
    }

    private func apply(_ action: (RegistrationMember) throws -> Void) {
        do {
            try action(member)
            dismiss()
        } catch { issue = error.localizedDescription }
    }
}
