import ChainCore
import SwiftUI
import UIKit

struct NotificationsFeature: Feature {
    var route: String { "notifications" }
    var title: String { "Notifications" }
    var placement: Placement { .pushed }
    var screenId: String { "s26" }

    func screen(_ args: RouteArgs, _ nav: ShellNavigator) -> some View {
        NotificationSettings(nav: nav)
    }
}

private struct NotificationSettings: View {
    let nav: ShellNavigator
    @ObservedObject private var store = MemberAlertStore.shared
    @ObservedObject private var identity = IdentityStore.shared
    @ObservedObject private var book = SquadronsStore.shared
    @State private var selection = Set<PushType>()
    @State private var turnOff = false
    @State private var configureServer = false
    @Environment(\.openURL) private var openURL
    @Environment(\.proposalHandoffAllowed) private var unlocked

    var body: some View {
        List {
            if let context = store.context {
                overview(context)
                if let issue = store.problem, context.trusted { problem(issue) }
                if !store.supported {
                    Section {
                        Label(NotificationChoices.message(.unavailable), systemImage: "iphone")
                        Text("This build can still review proposals in the app.").foregroundStyle(.secondary)
                    }
                } else if !context.trusted {
                    serverSetup
                } else if store.registration.desired.isEmpty && !store.registration.targets.isEmpty {
                    removal
                } else {
                    choices
                }
                if !store.registration.desired.isEmpty {
                    Section {
                        Button("Turn off alerts for this squadron", role: .destructive) { turnOff = true }
                            .frame(minHeight: TreasuryStyle.target)
                            .kitTestId("s26-disable")
                            .disabled(store.busy)
                    }
                }
            } else {
                prerequisites
            }
        }
        .treasuryList()
        .onAppear { selection = store.registration.desired }
        .onChange(of: store.context) { _ in selection = store.registration.desired }
        .onChange(of: store.registration.desired) { selection = $0 }
        .onDisappear { if store.review != nil { store.cancel() } }
        .confirmationDialog("Turn off these alerts?", isPresented: $turnOff, titleVisibility: .visible) {
            Button("Turn off", role: .destructive) { store.turnOff() }
        } message: {
            Text("This stops alerts on this device. If sign-in is needed, finish removing the registration here.")
        }
        .confirmationDialog("Use the OpenSquadron server?", isPresented: $configureServer, titleVisibility: .visible) {
            Button("Use api.opensquadron.com") {
                _ = SettingsStore.shared.saveServerUrl(MemberAlertSignIn.apiOrigin)
            }
        } message: {
            Text("This replaces your valuation server. It can see squadron addresses for prices. Registering alerts is a separate choice.")
        }
        .kitSheet(item: Binding(get: { store.review }, set: { value in
            if value == nil && store.review != nil { store.cancel() }
        })) { review in
            NotificationConsent(review: review, store: store)
        }
    }

    @ViewBuilder private var prerequisites: some View {
        if !identity.mode.canSign {
            Section {
                Label("Private member alerts", systemImage: "bell.badge")
                    .kitText(OSType.heading)
                Text("Connect a member wallet to manage alerts. Watching an address doesn’t enroll this device.")
                Button("Connect wallet") { nav.open("connect") }
                    .frame(minHeight: TreasuryStyle.target).kitTestId("s26-connect")
            }
        } else if book.currentMultisig == nil {
            Section {
                Text("Choose a squadron before setting up alerts.")
                Button("Choose squadron") { nav.open("squadrons") }
                    .frame(minHeight: TreasuryStyle.target).kitTestId("s26-squadron")
            }
        } else {
            Section {
                Text("Reconnect your wallet to verify the active account.")
                Button("Open wallet") { nav.open("connect") }.frame(minHeight: TreasuryStyle.target)
            }
        }
    }

    private func overview(_ context: AlertContext) -> some View {
        Section {
            VStack(alignment: .leading, spacing: TreasuryStyle.gap) {
                if let action = store.action {
                    HStack {
                        ProgressView()
                        Text(action).kitText(OSType.heading)
                    }
                    .accessibilityElement(children: .combine)
                } else {
                    Label(NotificationChoices.title(store.registration, issue: store.problem),
                          systemImage: store.registration.confirmed && store.problem == nil ? "bell" : "bell.slash")
                        .kitText(OSType.heading)
                        .foregroundStyle(TreasuryStyle.accent)
                }
                Text(book.name(for: context.scope.multisig) ?? "Mainnet squadron").kitText(OSType.label)
                KeyText(context.scope.multisig, full: true, testId: "s26-multisig")
                LabeledContent(context.wallet.displayName) { KeyText(context.scope.member) }
            }
            .kitTestId("s26-summary")
        } footer: {
            Text("The lock screen shows a generic update. Open the app to verify details with both RPC endpoints.")
        }
    }

    private var serverSetup: some View {
        Section {
            Text("Member alerts use the OpenSquadron API. Your current server won’t receive your device token or wallet proof.")
            Text(MemberAlertSignIn.apiOrigin).kitText(OSType.monoSmall).textSelection(.enabled)
            Button("Use OpenSquadron server") { configureServer = true }
                .frame(minHeight: TreasuryStyle.target).kitTestId("s26-configure-server")
        } header: { Text("Server") }
    }

    private func problem(_ issue: MemberAlertError) -> some View {
        Section {
            Label(NotificationChoices.message(issue), systemImage: "exclamationmark.circle")
                .fixedSize(horizontal: false, vertical: true).kitTestId("s26-problem")
            if issue == .permission, let url = URL(string: UIApplication.openSettingsURLString) {
                Button("Open iOS Settings") { openURL(url) }.frame(minHeight: TreasuryStyle.target)
            } else if issue == .verification {
                Button("Check endpoints") { nav.open("settings") }.frame(minHeight: TreasuryStyle.target)
            }
        }
    }

    private var removal: some View {
        Section {
            Text("Alerts are off here. Confirm removal with the same member wallet so the server stops sending to this device.")
            KitButton("Review removal", tone: .primary, wide: true, testId: "s26-revoke") { store.prepare([]) }
                .disabled(store.busy || !unlocked)
        }
    }

    @ViewBuilder private var choices: some View {
        Section("Proposals") { rows(NotificationChoices.proposals) }
        Section {
            rows(NotificationChoices.monitoring)
        } header: {
            Text("Monitoring")
        } footer: {
            Text("These alerts depend on the services monitoring this squadron.")
        }
        Section {
            KitButton(store.registration.empty ? "Review alerts" : "Review settings", tone: .primary,
                      wide: true, testId: "s26-review") { store.prepare(selection) }
                .disabled(!unlocked || store.busy || selection.isEmpty || store.problem == .storage ||
                    (store.registration.confirmed && selection == store.registration.desired && store.problem == nil))
        } footer: {
            Text("Choose at least one alert. iOS may ask for notification permission before you sign in.")
        }
    }

    private func rows(_ events: [PushType]) -> some View {
        ForEach(events, id: \.self) { event in
            Toggle(NotificationChoices.label(event), isOn: Binding(get: { selection.contains(event) }, set: { checked in
                if checked { selection.insert(event) } else { selection.remove(event) }
            }))
            .frame(minHeight: TreasuryStyle.target)
            .disabled(store.busy || store.problem == .storage)
            .kitTestId("s26-\(event.rawValue)")
        }
    }
}

private struct NotificationConsent: View {
    let review: AlertReview
    @ObservedObject var store: MemberAlertStore
    @Environment(\.proposalHandoffAllowed) private var unlocked

    var body: some View {
        NavigationStack {
            List {
                Section {
                    Text(review.events.isEmpty
                         ? "Remove this device’s alerts for this squadron."
                         : "Share your wallet address, squadron, device token and selected alerts with api.opensquadron.com.")
                        .fixedSize(horizontal: false, vertical: true)
                    ForEach(PushType.allCases.filter(review.events.contains), id: \.self) { event in
                        Label(NotificationChoices.label(event), systemImage: "checkmark")
                    }
                } footer: {
                    Text("This signs you in for up to ten minutes. No transaction is created and no funds move.")
                }
                Section("Mainnet") {
                    Text("Member · \(review.context.wallet.displayName)").kitText(OSType.label)
                    KeyText(review.context.scope.member, full: true)
                    Text("Squadron").kitText(OSType.label)
                    KeyText(review.context.scope.multisig, full: true)
                }
                Section("Exact sign-in message") {
                    Text(verbatim: review.proof.message)
                        .kitText(OSType.monoSmall).textSelection(.enabled)
                        .fixedSize(horizontal: false, vertical: true).kitTestId("s26-proof")
                }
                Section {
                    HoldToConfirm(.signIn, object: "for member alerts", done: "Opening \(review.context.wallet.displayName)",
                                  testId: "s26-hold") { store.confirm(review) }
                        .disabled(!unlocked || store.busy || review.id != store.review?.id)
                }
            }
            .treasuryList()
            .navigationTitle(review.events.isEmpty ? "Review removal" : "Review alerts")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { store.cancel() } }
            }
        }
    }
}
