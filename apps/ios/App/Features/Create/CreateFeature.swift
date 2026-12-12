import ChainCore
import SwiftUI

struct CreateFeature: Feature {
    var route: String { "create" }
    var title: String { "Create a squadron" }
    var placement: Placement { .pushed }
    var screenId: String { "create" }

    func screen(_ args: RouteArgs, _ nav: ShellNavigator) -> some View {
        CreateScreen(nav: nav)
    }
}

private struct CreateScreen: View {
    let nav: ShellNavigator
    @ObservedObject private var identity = IdentityStore.shared

    var body: some View {
        Group {
            if case .wallet(let app, let address) = identity.mode {
                CreateWorkspace(creator: address, nav: nav)
                    .id("\(app.rawValue)/\(address)")
            } else {
                List {
                    Section {
                        Label("Connect a wallet to create", systemImage: "wallet.pass")
                            .font(.headline)
                        Text("Your wallet becomes a member and pays for the new account. You’ll review costs before signing.")
                        if let address = identity.mode.key {
                            ReviewKey("Watching only", address)
                            Text("Watching an address gives you read access. Connect the wallet you want to use as a member.")
                                .font(.subheadline).foregroundStyle(TreasuryStyle.muted)
                        }
                        RegistrationButton(title: "Connect wallet", symbol: "wallet.pass") { nav.open("connect") }
                            .kitTestId("create-connect")
                    }
                }
                .treasuryList()
            }
        }
        .navigationTitle("Create a squadron")
        .navigationBarTitleDisplayMode(.inline)
    }
}

@MainActor
private struct CreateWorkspace: View {
    let nav: ShellNavigator
    @StateObject private var session: RegistrationSession
    @State private var draft: RegistrationDraft
    @State private var rules = false
    @Environment(\.proposalHandoffAllowed) private var allowed

    init(creator: String, nav: ShellNavigator) {
        self.nav = nav
        _draft = State(initialValue: RegistrationDraft(creator: creator))
        _session = StateObject(wrappedValue: RegistrationSession(creator: creator))
    }

    var body: some View {
        Group {
            switch session.phase {
            case .idle, .restoring: progress("Checking previous requests…")
            case .editing:
                if rules {
                    RegistrationRules(draft: $draft, notice: session.message, previous: { rules = false }) {
                        session.prepare($0, name: draft.localName)
                    }
                } else {
                    RegistrationRoster(draft: $draft, notice: session.message) { rules = true }
                }
            case .preparing: progress("Checking the fee and simulating creation…")
            case .ready:
                if let review = session.review {
                    RegistrationReview(
                        review: review, name: session.name, wallet: session.walletName,
                        edit: session.edit, confirm: session.confirm
                    )
                }
            case .checking: progress("Checking your wallet and the transaction…")
            case .wallet: progress("Waiting for \(session.walletName)…")
            case .unlocking: progress("Unlock to continue checking the signed transaction.")
            case .sending: progress("Confirming with both providers…")
            case .pending, .blocked, .confirmed:
                RegistrationResult(
                    confirmed: session.phase == .confirmed, receipt: session.receipt, message: session.message,
                    refresh: session.refresh, open: {
                        nav.back()
                        nav.open("home")
                    }
                )
            }
        }
        .onAppear { session.appear(allowed: allowed) }
        .onChange(of: allowed) { session.appear(allowed: $0) }
        .onDisappear(perform: session.leave)
    }

    private func progress(_ text: String) -> some View {
        VStack(spacing: TreasuryStyle.inset) {
            ProgressView()
            Text(text).font(.headline)
            if session.phase == .preparing {
                Button("Edit details", action: session.edit).frame(minHeight: TreasuryStyle.target)
            }
            if session.phase == .sending, let signature = session.receipt?.signature {
                Text("You can leave this screen. Return with the same wallet to check the signature.")
                    .foregroundStyle(TreasuryStyle.muted)
                ReviewKey("Creation signature", signature)
            }
        }
        .padding(TreasuryStyle.section)
        .multilineTextAlignment(.center)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(TreasuryStyle.paper)
        .kitTestId("create-progress")
    }
}

struct RegistrationButton: View {
    let title: String
    let symbol: String
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Label(title, systemImage: symbol)
                .font(.headline)
                .foregroundStyle(.white)
                .frame(maxWidth: .infinity, minHeight: TreasuryStyle.target)
        }
        .buttonStyle(.borderedProminent)
        .tint(TreasuryStyle.solid)
    }
}

struct RegistrationStep: View {
    let number: Int
    let title: String
    let detail: String

    var body: some View {
        VStack(alignment: .leading, spacing: TreasuryStyle.gap) {
            Text("Step \(number) of 3").font(.subheadline.weight(.medium)).foregroundStyle(TreasuryStyle.accent)
            Text(title).font(.title2.bold()).accessibilityAddTraits(.isHeader)
            Text(detail).font(.subheadline).foregroundStyle(TreasuryStyle.muted)
                .fixedSize(horizontal: false, vertical: true)
            ProgressView(value: Double(number), total: 3).accessibilityHidden(true)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.vertical, TreasuryStyle.gap)
    }
}

struct RegistrationNotice: View {
    let text: String

    var body: some View {
        Label(text, systemImage: "exclamationmark.circle")
            .font(.subheadline).fixedSize(horizontal: false, vertical: true)
            .accessibilityElement(children: .combine)
            .kitTestId("create-notice")
    }
}
