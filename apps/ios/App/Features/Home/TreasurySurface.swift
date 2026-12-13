import SwiftUI

/// The two tabs share one read. Never render a previous squadron while the selection changes.
struct TreasurySurface<Content: View>: View {
    @ObservedObject var nav: ShellNavigator
    @ObservedObject private var settings = SettingsStore.shared
    @ObservedObject private var squadrons = SquadronsStore.shared
    @ObservedObject private var data = TreasuryDataStore.shared
    @EnvironmentObject private var badges: ShellBadges
    @Environment(\.scenePhase) private var scenePhase
    private let content: (TreasuryDataStore) -> Content

    init(nav: ShellNavigator, @ViewBuilder content: @escaping (TreasuryDataStore) -> Content) {
        self.nav = nav
        self.content = content
    }

    var body: some View {
        let active = settings.settings
        let selection = squadrons.currentMultisig.map { TreasuryTarget($0, settings: active) }
        Group {
            if let selection {
                if data.target == selection {
                    content(data)
                        .id(selection.multisig)
                } else {
                    ProgressView("Checking squadron…")
                }
            } else {
                TreasuryWelcome(
                    hasArchived: !squadrons.archivedRows.isEmpty,
                    open: { nav.open($0) }
                )
            }
        }
        .task(id: scenePhase == .active ? selection : nil) {
            guard scenePhase == .active else { return }
            if selection == nil || selection != data.target {
                badges.set("proposals", 0)
            }
            await data.activate(selection, settings: active)
        }
        .onChange(of: data.overview?.snapshot) { snapshot in
            if let snapshot { squadrons.updateVerifiedThreshold(snapshot) }
        }
    }
}

/// S05 and S06 share the same entry point before a device has a saved squadron.
struct TreasuryWelcome: View {
    var hasArchived: Bool
    let open: (String) -> Void
    @State private var adding = false

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: TreasuryStyle.section) {
                VStack(alignment: .leading, spacing: TreasuryStyle.inset) {
                    Image(systemName: "building.columns.fill")
                        .font(.title2)
                        .foregroundStyle(TreasuryStyle.accent)
                        .frame(width: TreasuryStyle.target, height: TreasuryStyle.target)
                        .background(TreasuryStyle.wash, in: Circle())
                        .accessibilityHidden(true)
                    Text("Your Solana multisig")
                        .font(.largeTitle.bold())
                        .accessibilityAddTraits(.isHeader)
                    Text("Check vault balances and review proposals together. You only need a wallet to sign.")
                        .font(.body)
                        .foregroundStyle(TreasuryStyle.muted)
                        .fixedSize(horizontal: false, vertical: true)
                    Button {
                        adding = true
                    } label: {
                        Label("Open a squadron", systemImage: "plus")
                            .font(.headline)
                            .foregroundStyle(.white)
                            .frame(maxWidth: .infinity, minHeight: TreasuryStyle.target)
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(TreasuryStyle.solid)
                    .accessibilityHint("Paste a multisig address or link, or scan a QR code.")
                    .kitTestId("s05-open")
                    Button {
                        open("create")
                    } label: {
                        Label("Create a squadron", systemImage: "person.badge.plus")
                            .font(.headline)
                            .frame(maxWidth: .infinity, minHeight: TreasuryStyle.target)
                    }
                    .accessibilityHint("Choose members, set approval rules and review the costs before signing.")
                    .kitTestId("s05-create")
                }
                .padding(TreasuryStyle.section)
                .background(TreasuryStyle.raised, in: RoundedRectangle(cornerRadius: TreasuryStyle.radius))
                if hasArchived {
                    Button {
                        open("squadrons")
                    } label: {
                        Label("View archived squadrons", systemImage: "archivebox")
                            .frame(minHeight: TreasuryStyle.target)
                    }
                }
                Button {
                    open("connect")
                } label: {
                    Label("Wallet and watch settings", systemImage: "wallet.pass")
                        .frame(minHeight: TreasuryStyle.target)
                }
            }
            .padding(TreasuryStyle.inset)
        }
        .background(TreasuryStyle.paper)
        .tint(TreasuryStyle.accent)
        .kitTestId("s05-welcome")
        .sheet(isPresented: $adding) {
            NavigationStack {
                AddSquadronView { key in
                    SquadronsStore.shared.openSquadron(key)
                    adding = false
                }
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("Cancel") { adding = false }
                    }
                }
            }
        }
    }
}

struct TreasuryReadIssue: View {
    @ObservedObject var data: TreasuryDataStore
    let screen: String
    let open: (String) -> Void

    var body: some View {
        Section {
            VStack(alignment: .leading, spacing: TreasuryStyle.gap) {
                Label {
                    Text(data.mismatch ? "Verification stopped" : "Couldn’t refresh this squadron")
                        .font(.headline)
                } icon: {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .foregroundStyle(.red)
                }
                if data.mismatch {
                    Text("The two providers disagreed or the account failed validation. Check the address and both endpoints.")
                } else if let at = data.overview?.observedAt {
                    Text("Last updated \(KitTime.clock(at: at, now: data.currentNowMs)). Refresh before using these balances.")
                } else {
                    Text("Check your connection and both RPC endpoints in Settings.")
                }
                KitFlow(spacing: TreasuryStyle.gap, rowSpacing: TreasuryStyle.gap) {
                    KitButton("Try again", small: true, testId: "\(screen)-retry") {
                        Task { await data.refresh(multisig: nil) }
                    }
                    .disabled(data.isLoading)
                    Button("Settings") { open("settings") }
                        .buttonStyle(.bordered)
                        .frame(minHeight: TreasuryStyle.target)
                }
            }
            .font(.subheadline)
            .padding(.vertical, TreasuryStyle.gap)
        }
        .kitTestId("\(screen)-error")
    }
}
