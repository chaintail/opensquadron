import ChainCore
import SwiftUI

struct GovernanceSurface: View {
    let page: PolicyPage
    let nav: ShellNavigator
    let target: TreasuryTarget
    let overview: SquadronOverview?

    @StateObject private var model = GovernanceModel()
    @StateObject private var tracker = PendingCreationTracker()
    @ObservedObject private var identity = IdentityStore.shared
    @ObservedObject private var settings = SettingsStore.shared
    @Environment(\.proposalHandoffAllowed) private var allowed
    @Environment(\.scenePhase) private var phase
    @State private var draft: PolicyDraft?
    @State private var created: String?
    @State private var lookup: String?
    @State private var readID = UUID()
    @State private var statusID = UUID()

    private struct Scope: Equatable {
        let target: TreasuryTarget
        let active: Bool
        let hints: [String]
        let id: UUID
    }

    private struct Recovery: Equatable {
        let creator: String?
        let active: Bool
        let id: UUID
    }

    private var hints: [String] {
        let keys = overview?.snapshot.spendingLimits.map(\.address.value) ?? []
        return Array(Set(keys + [lookup].compactMap { $0 })).sorted()
    }

    private var scope: Scope {
        Scope(target: target, active: phase == .active && draft == nil, hints: hints, id: readID)
    }

    private var recovery: Recovery {
        Recovery(creator: identity.mode.canSign ? identity.mode.key : nil, active: allowed && draft == nil, id: statusID)
    }

    var body: some View {
        List {
            if let issue = model.issue {
                Section {
                    Label(issue, systemImage: "exclamationmark.triangle")
                    Button("Try again") { readID = UUID() }.frame(minHeight: TreasuryStyle.target)
                    Button("Check RPC settings") { nav.open("settings") }.frame(minHeight: TreasuryStyle.target)
                }
            } else if let group = model.group, group.multisig == target.multisig {
                if let index = created ?? tracker.confirmed?.index {
                    Section {
                        Button { nav.open("proposal/\(target.multisig)/\(index)") } label: {
                            Label("View proposal #\(index)", systemImage: "checkmark.circle")
                                .frame(minHeight: TreasuryStyle.target)
                        }
                    }
                }
                if tracker.blocked || (tracker.message != nil && tracker.confirmed == nil) { recoverySection }
                contents(group)
                if let note = PolicyAccess.note(identity.mode, in: group) {
                    Section {
                        Text(note).font(.subheadline).foregroundStyle(TreasuryStyle.muted)
                        if !identity.mode.canSign && group.autonomous {
                            Button("Connect wallet") { nav.open("connect") }
                                .frame(minHeight: TreasuryStyle.target).kitTestId("\(page.rawValue)-connect")
                        }
                    }
                }
                proof(group)
            } else {
                ProgressView("Checking rules with both providers…").frame(minHeight: TreasuryStyle.target)
            }
        }
        .treasuryList()
        .navigationBarTitleDisplayMode(.inline)
        .scrollDismissesKeyboard(.interactively)
        .sheet(item: $draft) { edit in
            PolicyEditor(draft: edit, overview: overview) { outcome in
                if case .submitted(_, let index, _) = outcome { created = index }
                if case .pending = outcome { created = nil }
                draft = nil
            }
        }
        .task(id: scope) {
            guard scope.active else { return }
            await refresh()
        }
        .task(id: recovery) {
            guard recovery.active else { return }
            await tracker.refresh(multisig: target.multisig, creator: recovery.creator, settings: settings.settings)
        }
        .onChange(of: identity.mode) { _ in draft = nil; created = nil }
        .refreshable {
            statusID = UUID()
            await refresh()
        }
    }

    private func refresh() async {
        await model.load(target: target, settings: settings.settings, hints: hints)
    }

    @ViewBuilder private func contents(_ group: VerifiedGovernance) -> some View {
        let creator = PolicyAccess.proposer(identity.mode, in: group)
        let ready = creator != nil && allowed && !tracker.blocked && !tracker.checking && !model.loading
        switch page {
        case .members:
            MemberSections(
                group: group, mode: identity.mode, canEdit: ready, nav: nav,
                edit: { begin($0, in: group) }
            )
        case .limits:
            LimitSections(
                group: group, mode: identity.mode, canEdit: ready, nav: nav, lookup: lookup, refreshing: model.loading,
                edit: { begin($0, in: group) }, verify: { lookup = $0; readID = UUID() }
            )
        }
    }

    private func begin(_ edit: PolicyEdit, in group: VerifiedGovernance) {
        guard allowed, !model.loading, !tracker.blocked, !tracker.checking, draft == nil,
              model.group == group, let creator = PolicyAccess.proposer(identity.mode, in: group) else { return }
        created = nil
        draft = PolicyDraft(edit: edit, governance: group, creator: creator)
    }

    private var recoverySection: some View {
        Section {
            Text(tracker.message ?? "Checking the previous proposal…").font(.subheadline)
            if let signature = tracker.entry?.signature {
                ReviewKey("Proposal creation signature", signature)
                Link("View on Solana Explorer", destination: SignRules.explorerTransactionURL(signature))
                    .frame(minHeight: TreasuryStyle.target)
            }
            if tracker.blocked {
                Button("Check status") { statusID = UUID() }
                    .disabled(tracker.checking).frame(minHeight: TreasuryStyle.target)
            }
        } header: { Text("Recent request") }
    }

    private func proof(_ group: VerifiedGovernance) -> some View {
        Section {
            DisclosureGroup {
                ReviewKey("Squadron", group.multisig)
                ReviewKey("Verified squadron slot", String(group.slot))
                ForEach(group.endpoints, id: \.self) { url in
                    ReviewKey("Provider", URL(string: url)?.host ?? "Verified provider")
                }
            } label: {
                Label("Verified squadron", systemImage: "checkmark.shield")
                    .foregroundStyle(TreasuryStyle.accent).frame(minHeight: TreasuryStyle.target)
            }
            Button { nav.open("activity") } label: {
                Label("View activity", systemImage: "clock.arrow.circlepath").frame(minHeight: TreasuryStyle.target)
            }
        }
    }
}
