import ChainCore
import SwiftUI

struct AgentsFeature: Feature {
    var route: String { "agents" }
    var title: String { "Agents" }
    var placement: Placement { .pushed }
    var screenId: String { "s22" }
    var links: [String] { ["/s/{multisig}/agents", "/s/{multisig}/agents/runs/{runId}"] }
    var optionalLinkArguments: Set<String> { ["multisig", "runId"] }
    var homeTab: String? { "more" }

    func screen(_ args: RouteArgs, _ nav: ShellNavigator) -> some View {
        AgentScreen(destination: AgentDestination(args), nav: nav)
    }
}

private struct AgentScreen: View {
    let destination: AgentDestination
    let nav: ShellNavigator
    @ObservedObject private var access = AdvisoryAccess.shared
    @ObservedObject private var identity = IdentityStore.shared
    @ObservedObject private var book = SquadronsStore.shared
    @ObservedObject private var settings = SettingsStore.shared
    @StateObject private var store = AgentReviewStore()
    @Environment(\.proposalHandoffAllowed) private var unlocked
    @Environment(\.openURL) private var openURL
    @State private var confirmPause = false
    @State private var setServer = false

    private struct Scope: Equatable {
        let context: AlertContext?
        let handle: UUID?
        let destination: AgentDestination
    }

    private var scope: Scope {
        // Invalidate immediately on any of the published identity, book or
        // connection changes, even before the shared lifecycle task runs.
        let ready = unlocked && access.active && identity.mode.canSign &&
            access.context?.scope.member == identity.mode.key &&
            access.context?.scope.multisig == book.currentMultisig &&
            access.context?.settings == settings.settings && AlertContext.current() == access.context
        return Scope(context: ready ? access.context : nil, handle: ready ? access.grant?.id : nil, destination: destination)
    }

    var body: some View {
        let input = scope
        List {
            if !unlocked {
                Label("Unlock to continue", systemImage: "lock")
            } else if let context = input.context {
                if !destination.permits(context) {
                    Section {
                        Text(AgentIssue.scope.localizedDescription)
                        Button("Choose squadron") { nav.open("squadrons") }
                    }
                } else if !context.trusted {
                    server(context)
                } else {
                    status(context)
                }
            } else {
                prerequisites
            }
        }
        .treasuryList()
        .task(id: input) {
            guard !Task.isCancelled else { return }
            confirmPause = false
            if let context = input.context { store.refresh(context, destination: destination) }
            else { store.close() }
        }
        .refreshable {
            guard let context = scope.context, !store.busy, !access.busy else { return }
            store.refresh(context, destination: destination)
            await store.settle()
        }
        .onDisappear {
            store.close()
            if access.review != nil { access.end() }
        }
        .confirmationDialog("Pause this agent?", isPresented: $confirmPause, titleVisibility: .visible,
                            presenting: store.pauseReview) { review in
            Button("Pause agent", role: .destructive) { store.confirmPause(review) }
            Button("Cancel", role: .cancel) { store.cancelPause() }
        } message: { review in
            Text("Stop future runs for \(AgentText.short(review.key)) in \(AgentText.short(review.grant.context.scope.multisig)). Existing proposals and permissions stay in place. Resume on the web dashboard.")
        }
        .confirmationDialog("Use the OpenSquadron server?", isPresented: $setServer, titleVisibility: .visible) {
            Button("Use api.opensquadron.com") {
                _ = SettingsStore.shared.saveServerUrl(MemberAlertSignIn.apiOrigin)
            }
        } message: {
            Text("This replaces your valuation server. It can see the squadron address. Private history still requires a separate sign-in.")
        }
        .kitSheet(item: Binding(get: { access.review }, set: { value in
            if value == nil && access.review != nil { access.end() }
        })) { review in
            AgentConsentView(review: review, access: access)
        }
        .kitSheet(item: Binding(get: { store.detail }, set: { value in
            if value == nil { store.dismissDetail() }
        })) { _ in
            AgentDetailView(store: store, access: access, nav: nav)
        }
    }

    @ViewBuilder private var prerequisites: some View {
        if !identity.mode.canSign {
            Section {
                Label("Member access", systemImage: "person.crop.circle")
                    .font(.headline)
                Text("Connect a member wallet to inspect the agent and its proposals.")
                Button("Connect wallet") { nav.open("connect") }
                    .frame(minHeight: TreasuryStyle.target)
            }
        } else if book.currentMultisig == nil {
            Section {
                Text("Choose a squadron to review its agent.")
                Button("Choose squadron") { nav.open("squadrons") }
                    .frame(minHeight: TreasuryStyle.target)
            }
        } else if access.active && AlertContext.current() == nil {
            Section {
                Text("Reconnect your wallet to review this squadron’s agent.")
                Button("Reconnect wallet") { nav.open("connect") }
                    .frame(minHeight: TreasuryStyle.target)
            }
        } else {
            ProgressView("Checking the connected wallet")
        }
    }

    private func server(_ context: AlertContext) -> some View {
        Section {
            Label("Check your connection", systemImage: "network")
                .font(.headline)
            Text(AgentIssue.origin.localizedDescription)
            if context.settings.networkDisplayName == "Mainnet" {
                Button("Use the OpenSquadron server") { setServer = true }
                    .frame(minHeight: TreasuryStyle.target)
            }
            Button("Connection settings") { nav.open("settings") }
                .frame(minHeight: TreasuryStyle.target)
        }
    }

    @ViewBuilder private func status(_ context: AlertContext) -> some View {
        if let issue = store.issue {
            Section {
                Label(issue.localizedDescription, systemImage: issue == .missing ? "cpu" : "exclamationmark.circle")
                    .fixedSize(horizontal: false, vertical: true)
                    .kitTestId("s22-issue")
                if issue == .missing { dashboard(context, setup: true) }
                if issue == .membership {
                    Button("Switch wallet") { nav.open("connect") }
                } else {
                    Button("Refresh") { store.refresh(context, destination: destination) }.disabled(store.busy)
                }
            }
        }
        if let snapshot = store.snapshot, snapshot.context == context {
            AgentOverview(snapshot: snapshot)
            if let grant = access.grant, grant == store.grant, grant.context == context {
                AgentHistoryView(store: store, destination: destination)
                Section {
                    if snapshot.profile.state != .paused {
                        Button("Pause agent", role: .destructive) {
                            store.preparePause()
                            confirmPause = store.pauseReview != nil
                        }
                        .disabled(store.busy)
                        .frame(minHeight: TreasuryStyle.target).kitTestId("s22-pause")
                    }
                    dashboard(context, setup: false)
                    Button("End private access") { access.end() }
                        .frame(minHeight: TreasuryStyle.target).kitTestId("s22-end")
                } footer: {
                    Text("Member access ends at \(AgentDate.time(grant.expiresAt)). Ending it here clears this device’s session.")
                }
            } else if access.grant == nil {
                privateAccess
                Section { dashboard(context, setup: false) }
            }
        }
        if store.busy || access.busy {
            Section {
                ProgressView(access.busy ? "Confirming member access" : "Checking the latest records")
                if access.busy { Button("Cancel sign-in") { access.end() } }
            }
        }
    }

    private var privateAccess: some View {
        Section {
            if let index = destination.index {
                Text("Check for a matching run for proposal #\(index).")
                    .font(.headline)
            }
            Text("Review runs, their reasons and briefings. Pausing an agent needs a separate confirmation.")
            if let reason = access.issue { Text(AgentIssue.from(reason).localizedDescription).font(.subheadline) }
            KitButton("Review sign-in", tone: .primary, wide: true, testId: "s22-sign-in") { access.prepare() }
                .disabled(access.busy || store.busy)
        } header: { Text("Private history") }
    }

    @ViewBuilder private func dashboard(_ context: AlertContext, setup: Bool) -> some View {
        if let url = AgentAPI.dashboard(context) {
            Button {
                guard scope.context == context, destination.permits(context) else { return }
                openURL(url)
            } label: {
                Label(setup ? "Set up on the web" : "Manage on the web", systemImage: "arrow.up.right.square")
                    .frame(minHeight: TreasuryStyle.target)
            }
            .kitTestId("s22-dashboard")
        }
    }
}

private struct AgentConsentView: View {
    let review: AdvisoryConsent
    @ObservedObject var access: AdvisoryAccess
    @Environment(\.proposalHandoffAllowed) private var unlocked

    var body: some View {
        NavigationStack {
            List {
                Section {
                    Text("Sign in to api.opensquadron.com with your member address and squadron. The app uses this session for private history and a pause you confirm separately.")
                    Text("No transaction is created. Access lasts at most ten minutes and stays in memory.")
                        .font(.subheadline).foregroundStyle(TreasuryStyle.muted)
                }
                Section("Mainnet") {
                    Text("Member · \(review.context.wallet.displayName)").font(.headline)
                    KeyText(review.context.scope.member, full: true)
                    Text("Squadron").font(.headline)
                    KeyText(review.context.scope.multisig, full: true)
                }
                Section("Exact sign-in message") {
                    Text(verbatim: review.proof.message).kitText(OSType.monoSmall)
                        .fixedSize(horizontal: false, vertical: true)
                        .textSelection(.enabled).kitTestId("s22-proof")
                }
                Section {
                    HoldToConfirm(.signIn, object: "for agent history", done: "Opening \(review.context.wallet.displayName)",
                                  testId: "s22-hold") { access.confirm(review) }
                        .disabled(!unlocked || access.busy || review.id != access.review?.id)
                }
            }
            .treasuryList()
            .navigationTitle("Member sign-in")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { access.end() } }
            }
        }
    }
}

enum AgentDate {
    static func date(_ ms: Int64) -> Date { Date(timeIntervalSince1970: TimeInterval(ms) / 1_000) }
    static func time(_ ms: Int64) -> String { date(ms).formatted(date: .omitted, time: .shortened) }
    static func string(_ ms: Int64) -> String { date(ms).formatted(date: .abbreviated, time: .shortened) }
}
