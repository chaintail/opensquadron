import ChainCore
import SwiftUI
import WebKit

struct DAppsFeature: Feature {
    var route: String { "apps" }
    var title: String { "Apps" }
    var placement: Placement { .tab }
    var order: Int { 3 }
    var screenId: String { "apps" }
    var glyph: KitGlyph? { .navigator }

    func screen(_ args: RouteArgs, _ nav: ShellNavigator) -> some View {
        TreasurySurface(nav: nav) { store in
            AppsLibrary(treasury: store, nav: nav)
        }
    }
}

private struct BrowserShortcut: Identifiable {
    let name: String
    let description: String
    let host: String
    let glyph: String
    var id: String { host }

    static let sites = [
        BrowserShortcut(name: "Jupiter", description: "Explore swaps", host: "jup.ag", glyph: "arrow.left.arrow.right"),
        BrowserShortcut(name: "Kamino", description: "View lending markets", host: "kamino.com", glyph: "building.columns"),
        BrowserShortcut(name: "Orca", description: "View liquidity pools", host: "www.orca.so", glyph: "drop"),
    ]
}

private enum BrowserDestination {
    case swap(DeclinedSwap)
    case receipt(BrowserReceipt, multisig: String)
}

private struct AppsLibrary: View {
    @ObservedObject var treasury: TreasuryDataStore
    @ObservedObject var nav: ShellNavigator
    @ObservedObject private var identity = IdentityStore.shared
    @Environment(\.proposalHandoffAllowed) private var allowed
    @State private var selected: Int64?
    @State private var location = ""
    @State private var issue: String?
    @State private var scope: BrowserScope?
    @State private var destination: BrowserDestination?
    @FocusState private var editing: Bool

    private var vaults: [VaultOption] {
        guard let snapshot = treasury.overview?.snapshot else { return [] }
        return AssetsLogic.vaultOptions(from: snapshot)
    }
    private var vault: VaultOption? {
        if let selected { return vaults.first { $0.index == selected } }
        return vaults.first
    }

    private var canPropose: Bool {
        guard case let .wallet(_, key) = identity.mode else { return false }
        return treasury.overview?.snapshot.members.contains { $0.key.value == key && $0.initiate } == true
    }

    private func openDestination() {
        defer { destination = nil }
        guard let destination, allowed else { return }
        switch destination {
        case .swap(let terms):
            guard terms.matches(.live) else {
                issue = "Wallet or squadron changed. Choose your vault again."
                return
            }
            nav.open(SwapFeature(), terms.arguments)
        case .receipt(let receipt, let multisig):
            guard treasury.target?.multisig == multisig else { return }
            if receipt.confirmed {
                nav.open("proposals")
                nav.open("proposal/\(multisig)/\(receipt.index)")
            } else {
                nav.open("send")
            }
        }
    }

    private func launch(_ text: String) {
        editing = false
        issue = nil
        guard allowed, let vault, let target = treasury.target, !treasury.hasError, !treasury.mismatch else {
            issue = "Select a verified vault before opening a website."
            return
        }
        do {
            let site = try BrowserAddress.resolve(text)
            let account = try BrowserVault(multisig: target.multisig, index: vault.index, candidate: vault.address)
            let visit = BrowserScope(site: site, vault: account, target: target, mode: identity.mode)
            guard visit.isCurrent else { throw BrowserIssue.session }
            location = ""
            scope = visit
        } catch {
            issue = (error as? BrowserIssue)?.localizedDescription ?? "Check this vault and try again."
        }
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 22) {
                if treasury.hasError || treasury.mismatch {
                    TreasuryReadIssue(data: treasury, screen: "apps", open: { nav.open($0) })
                } else if vaults.isEmpty && treasury.isLoading {
                    ProgressView("Checking vaults…")
                } else {
                    vaultChooser
                    addressBar
                    if let issue {
                        Label(issue, systemImage: "exclamationmark.circle")
                            .font(.subheadline).foregroundStyle(.red)
                            .accessibilityIdentifier("apps-issue")
                    }
                    if let vault, canPropose {
                        Button {
                            editing = false
                            nav.open(SwapFeature(), ["vault": String(vault.index)])
                        } label: {
                            HStack(spacing: 14) {
                                Image(systemName: "arrow.left.arrow.right").font(.title2.weight(.medium))
                                VStack(alignment: .leading, spacing: 4) {
                                    Text("Swap in OpenSquadron").font(.headline)
                                    Text("Get a quote for Vault \(String(vault.index)) without opening a site.")
                                        .font(.subheadline)
                                }
                                Spacer(minLength: 4)
                                Image(systemName: "chevron.right").font(.footnote.bold())
                            }
                            .foregroundStyle(TreasuryStyle.accent)
                            .padding(16).background(TreasuryStyle.wash, in: RoundedRectangle(cornerRadius: 19))
                        }
                        .buttonStyle(.plain).disabled(!allowed).accessibilityIdentifier("apps-native-swap")
                    }
                    VStack(alignment: .leading, spacing: 10) {
                        Text("Explore websites").font(.headline).accessibilityAddTraits(.isHeader)
                        VStack(spacing: 0) {
                            ForEach(BrowserShortcut.sites) { site in
                                Button { launch(site.host) } label: {
                                    HStack(spacing: 14) {
                                        Image(systemName: site.glyph)
                                            .font(.headline)
                                            .frame(width: 44, height: 44)
                                            .foregroundStyle(TreasuryStyle.accent)
                                            .background(TreasuryStyle.wash, in: RoundedRectangle(cornerRadius: 15, style: .continuous))
                                        VStack(alignment: .leading, spacing: 3) {
                                            Text(site.name).font(.headline)
                                            Text(site.description + " · " + site.host)
                                                .font(.subheadline).foregroundStyle(TreasuryStyle.muted)
                                        }
                                        Spacer(minLength: 4)
                                        Image(systemName: "arrow.up.right").font(.footnote.bold()).foregroundStyle(TreasuryStyle.muted)
                                    }
                                    .padding(.vertical, 14)
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                                .accessibilityHint("Opens \(site.host) without sharing your vault.")
                                .accessibilityIdentifier("apps-site-\(site.name)")
                                if site.id != BrowserShortcut.sites.last?.id { Divider().padding(.leading, 58) }
                            }
                        }
                        .padding(.horizontal, 16)
                        .background(TreasuryStyle.raised, in: RoundedRectangle(cornerRadius: 21, style: .continuous))
                    }
                    VStack(alignment: .leading, spacing: 8) {
                        Label("How vault connections work", systemImage: "hand.raised")
                            .font(.subheadline.weight(.semibold)).foregroundStyle(TreasuryStyle.accent)
                        Text("Sites see your vault address only after you connect. You can propose supported transfers and Jupiter swaps. Members still vote and execute separately.")
                        Text("Personal signatures and instant trades aren’t available here.")
                        Text("Never enter a recovery phrase or private key on a website.")
                    }
                    .font(.footnote).foregroundStyle(TreasuryStyle.muted)
                    .fixedSize(horizontal: false, vertical: true)
                }
            }
            .padding(.horizontal, TreasuryStyle.inset)
            .padding(.vertical, 20)
        }
        .background(TreasuryStyle.paper)
        .scrollDismissesKeyboard(.interactively)
        .toolbar {
            ToolbarItemGroup(placement: .keyboard) {
                if editing {
                    Spacer()
                    Button("Done") { editing = false }
                }
            }
        }
        .refreshable { await treasury.refresh(multisig: treasury.target?.multisig) }
        .fullScreenCover(item: $scope, onDismiss: openDestination) { current in
            VaultBrowser(scope: current) { destination = $0 }
        }
    }

    private var vaultChooser: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text("Your vault").font(.headline).accessibilityAddTraits(.isHeader)
                Spacer()
                Text("Solana Mainnet").font(.caption.weight(.medium)).foregroundStyle(TreasuryStyle.muted)
            }
            Menu {
                ForEach(vaults) { option in
                    Button {
                        selected = option.index
                        issue = nil
                    } label: {
                        if option.index == vault?.index {
                            Label(option.selectionLabel, systemImage: "checkmark")
                        } else { Text(option.selectionLabel) }
                    }
                }
            } label: {
                HStack(spacing: 12) {
                    Image(systemName: "building.columns.fill").foregroundStyle(TreasuryStyle.accent)
                    VStack(alignment: .leading, spacing: 5) {
                        Text(vault?.selectionLabel ?? "Choose a vault").font(.headline)
                        if let vault {
                            Text(KitTime.shortKey(vault.address)).font(.footnote.monospaced())
                                .foregroundStyle(TreasuryStyle.muted)
                        }
                    }
                    Spacer()
                    Image(systemName: "chevron.up.chevron.down").font(.caption.bold()).foregroundStyle(TreasuryStyle.accent)
                }
                .padding(16)
                .background(TreasuryStyle.raised, in: RoundedRectangle(cornerRadius: 20, style: .continuous))
            }
            .buttonStyle(.plain).accessibilityIdentifier("apps-vault")
            if case let .wallet(app, key) = identity.mode {
                Label("\(app.displayName) · \(KitTime.shortKey(key)) · \(canPropose ? "Can propose" : "View only")",
                      systemImage: canPropose ? "checkmark.circle" : "eye")
                    .font(.footnote).foregroundStyle(TreasuryStyle.muted)
            } else {
                Button { nav.open("connect") } label: {
                    Label("Connect a member wallet to propose", systemImage: "wallet.pass")
                        .font(.subheadline).frame(minHeight: 44)
                }
            }
        }
    }

    private var addressBar: some View {
        HStack(spacing: 8) {
            Image(systemName: "globe").foregroundStyle(TreasuryStyle.muted)
            TextField("Enter a website address", text: $location)
                .focused($editing)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .keyboardType(.URL)
                .submitLabel(.go)
                .onSubmit { launch(location) }
                .accessibilityIdentifier("apps-url")
            if !location.isEmpty {
                Button { location = ""; issue = nil } label: {
                    Image(systemName: "xmark.circle.fill").foregroundStyle(TreasuryStyle.muted).frame(width: 44, height: 44)
                }
                .accessibilityLabel("Clear address")
            }
            Button { launch(location) } label: {
                Image(systemName: "arrow.right.circle.fill").font(.title2)
                    .frame(width: 44, height: 44)
            }
            .disabled(location.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            .accessibilityLabel("Open website")
        }
        .padding(.leading, 16).padding(.trailing, 4).padding(.vertical, 4)
        .background(TreasuryStyle.raised, in: RoundedRectangle(cornerRadius: 18, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 18, style: .continuous)
            .strokeBorder(editing ? TreasuryStyle.accent : TreasuryStyle.muted.opacity(0.25)))
    }
}

private struct BrowserPage: UIViewRepresentable {
    let view: WKWebView
    func makeUIView(context: Context) -> WKWebView { view }
    func updateUIView(_ uiView: WKWebView, context: Context) {}
}

@MainActor
private struct VaultBrowser: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(\.proposalHandoffAllowed) private var allowed
    @ObservedObject private var identities = IdentityStore.shared
    @ObservedObject private var squadrons = SquadronsStore.shared
    @ObservedObject private var settings = SettingsStore.shared
    @ObservedObject private var proposals = ProposalsStore.shared
    @StateObject private var browser: BrowserSession
    private let onOpen: (BrowserDestination) -> Void

    init(scope: BrowserScope, onOpen: @escaping (BrowserDestination) -> Void) {
        _browser = StateObject(wrappedValue: BrowserSession(scope: scope))
        self.onOpen = onOpen
    }

    private var requestBinding: Binding<BrowserPrompt?> {
        let id = browser.prompt?.id
        return Binding(get: { browser.prompt }, set: { value in
            if value == nil, let id { browser.cancel(id) }
        })
    }

    private func close(_ destination: BrowserDestination? = nil) {
        browser.stop()
        if let destination { onOpen(destination) }
        dismiss()
    }

    var body: some View {
        VStack(spacing: 0) {
            header
            Divider()
            status
            ZStack {
                BrowserPage(view: browser.view)
                    .allowsHitTesting(browser.alternative == nil && browser.loadProblem == nil)
                    .accessibilityHidden(browser.alternative != nil || browser.loadProblem != nil)
                if let alternative = browser.alternative {
                    SeparateSwapOffer(offer: alternative, cancel: browser.dismissAlternative) {
                        guard allowed, let terms = browser.takeAlternative() else { return }
                        close(.swap(terms))
                    }
                    .background(TreasuryStyle.paper)
                } else if let error = browser.loadProblem {
                    VStack(spacing: 16) {
                        Image(systemName: "globe").font(.largeTitle).foregroundStyle(TreasuryStyle.muted)
                        Text(error).multilineTextAlignment(.center)
                        if browser.canRetry {
                            Button("Try again") { browser.retry() }.buttonStyle(.borderedProminent)
                        }
                        Button("Close website") { close() }.frame(minHeight: 44)
                    }
                    .padding(24).frame(maxWidth: .infinity, maxHeight: .infinity).background(TreasuryStyle.paper)
                }
            }
            if browser.alternative == nil {
                Divider()
                controls
            }
        }
        .background(TreasuryStyle.raised)
        .tint(TreasuryStyle.accent)
        .onAppear { browser.start(active: allowed) }
        .onChange(of: allowed) { browser.setActive($0) }
        .onChange(of: identities.mode) { _ in close() }
        .onChange(of: squadrons.currentMultisig) { _ in close() }
        .onChange(of: proposals.scopeID) { _ in close() }
        .onChange(of: settings.settings) { _ in
            if !browser.scope.isCurrent { close() }
        }
        .onDisappear { browser.stop() }
        .sheet(item: requestBinding) { item in
            switch item.intent {
            case .connect:
                SitePermissions(browser: browser, request: item)
            case .propose(let request):
                SiteProposalPreview(browser: browser, item: item, request: request)
            }
        }
        .sheet(isPresented: $browser.showingDetails) {
            SitePermissions(browser: browser, request: nil)
        }
    }

    @ViewBuilder
    private var status: some View {
        if browser.checking {
            HStack(spacing: 10) {
                ProgressView()
                Text("Checking vault and accounts…").font(.footnote.weight(.medium))
                Spacer()
                Button("Cancel") { browser.cancel() }.frame(minHeight: 44)
            }
            .padding(.horizontal, 16).background(TreasuryStyle.wash)
            .accessibilityIdentifier("apps-checking")
        } else if let notice = browser.notice {
            HStack {
                Text(notice).font(.footnote).fixedSize(horizontal: false, vertical: true)
                Spacer()
                Button { browser.notice = nil } label: { Image(systemName: "xmark").frame(width: 44, height: 44) }
                    .accessibilityLabel("Dismiss")
            }
            .padding(.leading, 16).padding(.vertical, 6)
            .background(TreasuryStyle.wash)
            .accessibilityIdentifier("apps-status")
        } else if let receipt = browser.receipt, browser.alternative == nil {
            HStack {
                VStack(alignment: .leading, spacing: 4) {
                    Text(receipt.confirmed ? "Proposal #\(receipt.index) created" : "Confirmation pending")
                        .font(.subheadline.bold())
                    Text(receipt.confirmed ? "Members still need to vote." : "Check its signature before trying again.")
                        .font(.footnote)
                    Button(receipt.confirmed ? "Review proposal" : "Check status in Send") {
                        close(.receipt(receipt, multisig: browser.scope.vault.multisig))
                    }
                    .frame(minHeight: 44).disabled(!allowed)
                }
                Spacer()
                Button { browser.receipt = nil } label: { Image(systemName: "xmark").frame(width: 44, height: 44) }
                    .accessibilityLabel("Dismiss status")
            }
            .padding(.leading, 16).padding(.top, 10)
            .background(TreasuryStyle.wash)
            .accessibilityIdentifier("apps-receipt")
        }
    }

    private var header: some View {
        HStack(spacing: 6) {
            Button { close() } label: { Image(systemName: "xmark").frame(width: 44, height: 44) }
                .accessibilityLabel("Close website and disconnect")
            Button { browser.showingDetails = true } label: {
                VStack(spacing: 3) {
                    Text(browser.origin.replacingOccurrences(of: "https://", with: ""))
                        .font(.subheadline.weight(.semibold)).foregroundStyle(Color.primary)
                        .multilineTextAlignment(.center).fixedSize(horizontal: false, vertical: true)
                    Label(browser.connected ? "Vault \(browser.scope.vault.index) connected" : "Not connected",
                          systemImage: browser.connected ? "link" : "lock.fill")
                        .font(.caption).foregroundStyle(browser.connected ? TreasuryStyle.accent : TreasuryStyle.muted)
                }
                .padding(.horizontal, 10).padding(.vertical, 6)
                .frame(maxWidth: .infinity, minHeight: 44)
                .background(browser.connected ? TreasuryStyle.wash : TreasuryStyle.paper, in: RoundedRectangle(cornerRadius: 16))
            }
            .disabled(browser.alternative != nil || browser.checking)
            .accessibilityHint("View the full origin and vault permissions")
            .accessibilityIdentifier("apps-origin")
            if browser.loading {
                ProgressView().frame(width: 44, height: 44).accessibilityLabel("Loading website")
            } else {
                Button { browser.retry() } label: { Image(systemName: "arrow.clockwise").frame(width: 44, height: 44) }
                    .disabled(!browser.canRetry)
                    .accessibilityLabel("Reload website and disconnect")
            }
        }
        .padding(.horizontal, 5).padding(.vertical, 5)
    }

    private var controls: some View {
        HStack {
            Button { browser.view.goBack() } label: { Image(systemName: "chevron.left").frame(width: 44, height: 44) }
                .disabled(!browser.canGoBack).accessibilityLabel("Back")
            Button { browser.view.goForward() } label: { Image(systemName: "chevron.right").frame(width: 44, height: 44) }
                .disabled(!browser.canGoForward).accessibilityLabel("Forward")
            Spacer()
            Button { browser.showingDetails = true } label: {
                Label("Vault \(browser.scope.vault.index)", systemImage: browser.connected ? "link" : "wallet.pass")
                    .font(.subheadline.weight(.semibold)).frame(minHeight: 44)
            }
            .disabled(browser.checking)
            .accessibilityLabel("View site permissions for vault \(browser.scope.vault.index)")
            if browser.connected {
                Button("Disconnect") { browser.disconnect() }
                    .frame(minHeight: 44).font(.subheadline)
                    .accessibilityLabel("Disconnect vault")
            }
        }
        .padding(.horizontal, 12)
    }
}
