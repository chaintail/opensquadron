import ChainCore
import SwiftUI

struct MembersFeature: Feature {
    var route: String { "members" }
    var title: String { "Members" }
    var placement: Placement { .pushed }
    var screenId: String { "members" }

    func screen(_ args: RouteArgs, _ nav: ShellNavigator) -> some View {
        TreasurySurface(nav: nav) { data in
            if let target = data.target {
                GovernanceSurface(page: .members, nav: nav, target: target, overview: data.overview)
            }
        }
    }
}

struct MemberSections: View {
    let group: VerifiedGovernance
    let mode: IdentityMode
    let canEdit: Bool
    let nav: ShellNavigator
    let edit: (PolicyEdit) -> Void
    @ObservedObject private var book = SendAddressBook.shared
    @State private var search = ""

    private var rules: MultisigAccount { group.account }
    private var contacts: [String: String] {
        let rows = (try? book.contacts(in: group.multisig)) ?? []
        return Dictionary(rows.map { ($0.address, $0.name) }, uniquingKeysWith: { first, _ in first })
    }

    var body: some View {
        summary
        governance
        members
        Section {
            Button { nav.open("limits") } label: {
                Label("Review spending limits", systemImage: "banknote")
                    .frame(minHeight: TreasuryStyle.target)
            }
            Button { nav.open("address-book") } label: {
                Label("Address book", systemImage: "person.crop.rectangle.stack")
                    .frame(minHeight: TreasuryStyle.target)
            }
        } footer: {
            Text("Spending authority is separate from membership. Removing a member alone does not revoke a spending limit.")
        }
    }

    private var summary: some View {
        Section {
            VStack(alignment: .leading, spacing: TreasuryStyle.inset) {
                VStack(alignment: .leading, spacing: 4) {
                    Text("\(rules.threshold) of \(group.voters) voters")
                        .font(.largeTitle.weight(.semibold)).monospacedDigit()
                        .foregroundStyle(TreasuryStyle.accent)
                    Text("Approvals needed to pass a proposal")
                        .font(.subheadline).foregroundStyle(TreasuryStyle.muted)
                }
                .accessibilityElement(children: .combine)
                KitFlow(spacing: TreasuryStyle.inset, rowSpacing: TreasuryStyle.gap) {
                    Label("\(rules.members.count) members", systemImage: "person.2")
                    Label(PolicyWording.delay(rules.timeLock), systemImage: "timer")
                }
                .font(.subheadline.weight(.medium))
            }
            .padding(.vertical, TreasuryStyle.gap)
            .listRowBackground(TreasuryStyle.wash)
            .kitTestId("members-summary")
            ForEach(PolicyAccess.warnings(group), id: \.self) { text in
                Label(text, systemImage: "exclamationmark.triangle")
                    .font(.subheadline).fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    private var governance: some View {
        Section {
            if group.autonomous {
                Label("Members govern this squadron", systemImage: "person.2.fill")
                    .font(.subheadline.weight(.medium))
            } else {
                ReviewKey("Configuration authority", rules.configAuthority)
                Text("This authority can change members and approval rules without a member vote.")
                    .font(.subheadline).foregroundStyle(TreasuryStyle.muted)
            }
            rule(.threshold, value: "\(rules.threshold) of \(group.voters)")
            rule(.timeLock, value: PolicyWording.delay(rules.timeLock))
            rule(.collector, value: rules.rentCollector.map(KitTime.shortKey) ?? "Disabled")
            DisclosureGroup("How access works") {
                Text("Proposers open requests. Voters approve or reject them. Executors carry out approved changes after the time lock.")
                Text("Propose-only access is suitable for automation. This permission alone cannot move funds through a proposal.")
                if let address = rules.rentCollector {
                    ReviewKey("Rent collector", address)
                    Text("Rent from closed proposal and transaction accounts goes to this address.")
                } else {
                    Text("Proposal and transaction account rent cannot be reclaimed while collection is disabled.")
                }
                ReviewKey("Latest transaction index", rules.transactionIndex)
                ReviewKey("Voting closed through index", rules.staleTransactionIndex)
            }
            .font(.subheadline).frame(minHeight: TreasuryStyle.target)
        } header: { Text("Rules") }
    }

    @ViewBuilder private func rule(_ item: PolicyEdit, value: String) -> some View {
        if canEdit {
            Button { edit(item) } label: {
                HStack(spacing: TreasuryStyle.gap) {
                    LabeledContent(item.title, value: value).foregroundStyle(.primary)
                    Image(systemName: "chevron.right").font(.caption.bold()).accessibilityHidden(true)
                }
                .frame(minHeight: TreasuryStyle.target)
            }
            .accessibilityHint("Propose a change")
        } else {
            LabeledContent(item.title, value: value).frame(minHeight: TreasuryStyle.target)
        }
    }

    private var members: some View {
        let names = contacts
        let term = search.trimmingCharacters(in: .whitespacesAndNewlines)
        let results = rules.members.filter {
            term.isEmpty || $0.key.contains(term) || names[$0.key]?.localizedCaseInsensitiveContains(term) == true
        }
        let ordered = results.filter { $0.key == mode.key } + results.filter { $0.key != mode.key }
        return Section {
            if canEdit {
                Button { edit(.addMember) } label: {
                    Label("Add member", systemImage: "person.badge.plus")
                        .font(.headline).frame(minHeight: TreasuryStyle.target)
                }.kitTestId("members-add")
            }
            if rules.members.count > 5 || !search.isEmpty {
                TextField("Find a name or address", text: $search)
                    .autocorrectionDisabled().textInputAutocapitalization(.never)
                    .frame(minHeight: TreasuryStyle.target)
            }
            if ordered.isEmpty { Text("No matching members").foregroundStyle(TreasuryStyle.muted) }
            ForEach(ordered, id: \.key) { member in row(member, name: names[member.key]) }
        } header: { Text("Access") } footer: {
            if let note = PolicyAccess.status(group.discovery) {
                Text(note + " A complete list is required to remove a member.")
            } else if !names.isEmpty {
                Text("Names are from your address book. Verify the full wallet address before proposing a change.")
            }
        }
    }

    private func row(_ member: StoredMember, name: String?) -> some View {
        let role = PolicyAccess.role(of: member.key, mode: mode)
        let limits = PolicyAccess.limits(group, for: member.key)
        return DisclosureGroup {
            ReviewKey("Member address", member.key)
            if !limits.isEmpty {
                Button { nav.open("limits") } label: {
                    Label("Review spending access", systemImage: "banknote").frame(minHeight: TreasuryStyle.target)
                }
            }
            if canEdit && group.discovery == .complete {
                Button("Propose removal", role: .destructive) { edit(.removeMember(member)) }
                    .frame(minHeight: TreasuryStyle.target)
            }
        } label: {
            HStack(alignment: .top, spacing: 12) {
                Image(systemName: member.permissions.mask == 1 ? "gearshape" : "person")
                    .font(.body.weight(.medium)).foregroundStyle(TreasuryStyle.accent)
                    .frame(width: 36, height: 36).background(TreasuryStyle.wash, in: Circle()).accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 5) {
                    if let role { Text(role).font(.caption.bold()).foregroundStyle(TreasuryStyle.accent) }
                    if let name { Text(name).font(.headline) }
                    Text(KitTime.shortKey(member.key)).font(.subheadline.monospaced().weight(.medium))
                    Text(PolicyWording.permissions(member.permissions)).font(.subheadline).foregroundStyle(TreasuryStyle.muted)
                    if !limits.isEmpty {
                        Label("\(limits.count) spending \(limits.count == 1 ? "limit" : "limits")", systemImage: "banknote")
                            .font(.caption.weight(.medium))
                    }
                }
            }
            .accessibilityElement(children: .combine)
            .padding(.vertical, 6)
        }
    }
}
