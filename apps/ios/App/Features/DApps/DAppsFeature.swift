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
        BrowserShortcut(name: "Jupiter", description: "Swap", host: "jup.ag", glyph: "arrow.left.arrow.right"),
        BrowserShortcut(name: "Kamino", description: "Lending", host: "kamino.com", glyph: "building.columns"),
        BrowserShortcut(name: "Orca", description: "Liquidity", host: "www.orca.so", glyph: "drop"),
    ]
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
    @FocusState private var editing: Bool

    private var vaults: [VaultOption] {
        guard let snapshot = treasury.overview?.snapshot else { return [] }
        return AssetsLogic.vaultOptions(from: snapshot)
    }
    private var vault: VaultOption? {
        if let selected { return vaults.first { $0.index == selected } }
        return vaults.first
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
                    VStack(alignment: .leading, spacing: 10) {
                        Text("Explore").font(.headline).accessibilityAddTraits(.isHeader)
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
                        Text("You decide when to share this vault’s address. Supported requests open as proposals. Sites that require personal signatures or instant execution may not work.")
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
        .refreshable { await treasury.refresh(multisig: treasury.target?.multisig) }
        .fullScreenCover(item: $scope) { current in
            VaultBrowser(scope: current)
        }
    }

    private var vaultChooser: some View {
        VStack(alignment: .leading, spacing: 8) {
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
            if !identity.mode.canSign {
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
            TextField("Enter a website", text: $location)
                .focused($editing)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .keyboardType(.URL)
                .submitLabel(.go)
                .onSubmit { launch(location) }
                .accessibilityIdentifier("apps-url")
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
    @StateObject private var browser: BrowserSession
    @State private var showingDetails = false

    init(scope: BrowserScope) {
        _browser = StateObject(wrappedValue: BrowserSession(scope: scope))
    }

    var body: some View {
        VStack(spacing: 0) {
            header
            if let notice = browser.notice {
                HStack {
                    Text(notice).font(.footnote).fixedSize(horizontal: false, vertical: true)
                    Spacer()
                    Button { browser.notice = nil } label: { Image(systemName: "xmark").frame(width: 44, height: 44) }
                        .accessibilityLabel("Dismiss")
                }
                .padding(.leading, 16)
                .background(TreasuryStyle.wash)
                .accessibilityIdentifier("apps-status")
            }
            Divider()
            ZStack {
                BrowserPage(view: browser.view)
                if let error = browser.loadProblem {
                    VStack(spacing: 16) {
                        Image(systemName: "globe").font(.largeTitle).foregroundStyle(TreasuryStyle.muted)
                        Text(error).multilineTextAlignment(.center)
                        Button("Try again") { browser.retry() }.buttonStyle(.borderedProminent)
                    }
                    .padding(24).frame(maxWidth: .infinity, maxHeight: .infinity).background(TreasuryStyle.paper)
                }
            }
            Divider()
            controls
        }
        .background(TreasuryStyle.raised)
        .onAppear { browser.start(active: allowed) }
        .onChange(of: allowed) { browser.setActive($0) }
        .onChange(of: identities.mode) { _ in browser.disconnect(); dismiss() }
        .onChange(of: squadrons.currentMultisig) { _ in browser.disconnect(); dismiss() }
        .onChange(of: settings.settings) { _ in
            if !browser.scope.isCurrent { browser.disconnect(); dismiss() }
        }
        .onDisappear { browser.stop() }
        .sheet(item: Binding(get: { browser.prompt }, set: { if $0 == nil { browser.cancel() } })) { item in
            switch item.intent {
            case .connect:
                permission(item).presentationDetents([.medium, .large])
            case .propose(let request, _):
                NativeProposalReview(
                    request: request, source: item.origin,
                    isCurrent: { browser.current(item) }
                ) { result in
                    switch result {
                    case .submitted(_, let index, let proposal):
                        browser.complete(item, index: index, proposal: proposal, confirmed: true)
                    case .pending(_, let index, let proposal):
                        browser.complete(item, index: index, proposal: proposal, confirmed: false)
                    case .cancelled: browser.cancel(item.id)
                    case .failed: browser.reject(item)
                    }
                }
            }
        }
        .alert("Website connection", isPresented: $showingDetails) {
            if browser.connected { Button("Disconnect vault", role: .destructive) { browser.disconnect() } }
            Button("Done", role: .cancel) {}
        } message: {
            Text(browser.origin + "\n\n" + (browser.connected ? "Connected to " + browser.scope.vault.address : "This site cannot see your vault address through OpenSquadron."))
        }
    }

    private var header: some View {
        HStack(spacing: 6) {
            Button { dismiss() } label: { Image(systemName: "xmark").frame(width: 44, height: 44) }
                .accessibilityLabel("Close website")
            Button { showingDetails = true } label: {
                VStack(spacing: 2) {
                    Text(browser.origin.replacingOccurrences(of: "https://", with: ""))
                        .font(.subheadline.weight(.semibold)).foregroundStyle(Color.primary)
                        .multilineTextAlignment(.center).fixedSize(horizontal: false, vertical: true)
                    Text(browser.connected ? "Vault \(browser.scope.vault.index) connected" : "Not connected")
                        .font(.caption).foregroundStyle(browser.connected ? TreasuryStyle.accent : TreasuryStyle.muted)
                }
                .frame(maxWidth: .infinity, minHeight: 44)
            }
            .accessibilityIdentifier("apps-origin")
            if browser.loading {
                ProgressView().frame(width: 44, height: 44)
            } else {
                Button { browser.retry() } label: { Image(systemName: "arrow.clockwise").frame(width: 44, height: 44) }
                    .accessibilityLabel("Reload website")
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
            Button { showingDetails = true } label: {
                Label("Vault \(browser.scope.vault.index)", systemImage: browser.connected ? "link" : "wallet.pass")
                    .font(.subheadline.weight(.semibold)).frame(minHeight: 44)
            }
            .accessibilityLabel("View site permissions for vault \(browser.scope.vault.index)")
        }
        .padding(.horizontal, 16)
    }

    private func permission(_ item: BrowserPrompt) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                Label("OpenSquadron", systemImage: "building.columns").font(.headline).foregroundStyle(TreasuryStyle.accent)
                Text("Connect Vault \(browser.scope.vault.index)?").font(.title2.bold()).accessibilityAddTraits(.isHeader)
                Text(item.origin).font(.headline).textSelection(.enabled)
                Text("This site can see your vault address, read its public balances and ask you to create proposals. It cannot sign, vote or move funds.")
                    .foregroundStyle(TreasuryStyle.muted)
                Text(browser.scope.vault.address).font(.footnote.monospaced()).textSelection(.enabled)
                    .padding(14).frame(maxWidth: .infinity, alignment: .leading)
                    .background(TreasuryStyle.wash, in: RoundedRectangle(cornerRadius: 14, style: .continuous))
                Button { browser.allow(item) } label: {
                    Text("Connect this vault").font(.headline).frame(maxWidth: .infinity, minHeight: 44)
                }
                .buttonStyle(.borderedProminent).tint(TreasuryStyle.solid)
                .disabled(!allowed || !browser.current(item)).accessibilityIdentifier("apps-connect")
                Button("Cancel") { browser.cancel(item.id) }.frame(maxWidth: .infinity, minHeight: 44)
            }
            .padding(.horizontal, 22).padding(.vertical, 28)
        }
        .background(TreasuryStyle.paper)
    }
}
