import ChainCore
import SwiftUI

struct SwapFeature: Feature {
    var route: String { "swap" }
    var title: String { "Swap" }
    var placement: Placement { .pushed }
    var screenId: String { "swap" }

    func screen(_ args: RouteArgs, _ nav: ShellNavigator) -> some View {
        TreasurySurface(nav: nav) { data in
            if let target = data.target {
                if args.optional("declined") != nil {
                    DeclinedSwapDestination(target: target, overview: data.overview, args: args, nav: nav)
                } else {
                    SwapForm(target: target, overview: data.overview, args: args, nav: nav)
                }
            }
        }
    }
}

private struct DeclinedSwapDestination: View {
    let target: TreasuryTarget
    let overview: SquadronOverview?
    let args: RouteArgs
    let nav: ShellNavigator
    @ObservedObject private var identity = IdentityStore.shared
    @ObservedObject private var proposals = ProposalsStore.shared

    var body: some View {
        if let terms = DeclinedSwap.read(args), terms.multisig == target.multisig,
           terms.scope == proposals.scopeID, identity.mode.key == terms.creator, terms.matches(.live) {
            SwapForm(target: target, overview: overview, args: args, nav: nav, declined: terms)
        } else {
            VStack(spacing: TreasuryStyle.inset) {
                Label("Start a new swap", systemImage: "arrow.clockwise").font(.title2.bold())
                Text("The wallet or squadron changed. Open Swap again to choose new terms.")
                    .foregroundStyle(TreasuryStyle.muted)
                Button("Back to Apps") { nav.back() }.frame(minHeight: TreasuryStyle.target)
            }
            .multilineTextAlignment(.center).padding(TreasuryStyle.inset)
        }
    }
}

private struct SwapForm: View {
    let target: TreasuryTarget
    let overview: SquadronOverview?
    let nav: ShellNavigator
    let declined: DeclinedSwap?
    @ObservedObject private var identity = IdentityStore.shared
    @ObservedObject private var settings = SettingsStore.shared
    @Environment(\.proposalHandoffAllowed) private var handoffAllowed
    @Environment(\.locale) private var locale
    @StateObject private var candidates = SwapCandidates()
    @StateObject private var tracker = PendingCreationTracker()
    @State private var draft: SwapDraft
    @State private var balance: SwapFunds?
    @State private var read = UUID()
    @State private var issue: String?
    @State private var checking = false
    @State private var recovery = UUID()
    @FocusState private var editing: Bool

    init(target: TreasuryTarget, overview: SquadronOverview?, args: RouteArgs, nav: ShellNavigator, declined: DeclinedSwap? = nil) {
        self.target = target
        self.overview = overview
        self.nav = nav
        self.declined = declined
        let sell = SwapAsset.allCases.first { $0.mint == args.optional("mint") } ?? .usdc
        _draft = State(initialValue: declined?.draft ?? SwapDraft(vault: args.optional("vault") ?? "0", sell: sell))
    }

    private var separator: String { locale.decimalSeparator ?? "." }
    private var creator: String? { identity.mode.canSign ? identity.mode.key : nil }
    private var active: Bool { handoffAllowed && candidates.review == nil }

    private var input: SwapInput? {
        guard !checking, let balance else { return nil }
        return try? draft.input(multisig: target.multisig, separator: separator, available: balance.available)
    }

    private struct FundsKey: Equatable {
        let target: TreasuryTarget
        let index: UInt8?
        let sell: SwapAsset
        let buy: SwapAsset
        let active: Bool
    }

    private var fundsKey: FundsKey {
        FundsKey(target: target, index: draft.index, sell: draft.sell, buy: draft.buy, active: active)
    }

    private struct RecoveryKey: Equatable {
        let key: String?
        let active: Bool
        let retry: UUID
    }

    var body: some View {
        Form {
            if let declined { DeclinedSwapSection(terms: declined) }
            if tracker.entry != nil || tracker.message != nil { recoverySection }
            vaultSection
            exchangeSection
            detailsSection
            if let quote = candidates.quote {
                SwapQuoteSection(quote: quote, funds: balance)
            }
            actions
        }
        .treasuryList()
        .navigationBarTitleDisplayMode(.inline)
        .scrollDismissesKeyboard(.interactively)
        .toolbar {
            ToolbarItemGroup(placement: .keyboard) {
                Spacer()
                Button("Done") { editing = false }
            }
        }
        .onChange(of: draft) { _ in candidates.clear() }
        .onChange(of: identity.mode) { _ in candidates.clear() }
        .onChange(of: separator) { _ in candidates.clear() }
        .task(id: fundsKey) {
            guard active else {
                if candidates.review == nil { candidates.clear() }
                return
            }
            await refreshBalance()
        }
        .task(id: RecoveryKey(key: creator, active: active, retry: recovery)) {
            guard active else { return }
            await tracker.refresh(multisig: target.multisig, creator: creator, settings: settings.settings)
        }
        .task(id: candidates.token) { await updateQuotes() }
        .refreshable { await refreshBalance() }
        .sheet(item: $candidates.review, onDismiss: { candidates.clear() }) { ticket in
            NativeProposalReview(swap: ticket.request, isCurrent: {
                candidates.review?.id == ticket.id && ticket.matches(.live)
            }) { outcome in
                candidates.review = nil
                candidates.clear()
                guard ticket.matches(.live) else { return }
                switch outcome {
                case .submitted(_, let index, _):
                    draft.amount = ""
                    nav.back()
                    nav.open("proposals")
                    nav.open("proposal/\(target.multisig)/\(index)")
                case .pending:
                    draft.amount = ""
                    recovery = UUID()
                case .failed, .cancelled: break
                }
            }
        }
    }

    private func refreshBalance() async {
        guard active else { return }
        let id = UUID()
        let key = fundsKey
        let config = settings.settings
        read = id
        balance = nil
        candidates.clear()
        issue = nil
        checking = true
        defer { if read == id { checking = false } }
        guard let index = key.index else { return }
        do {
            let rpc = try LiveChainComposition.makeRpcClient(settings: config)
            let result = try await SwapProposalComposer(rpc: rpc).funds(
                multisig: target.multisig, index: index, sell: key.sell, buy: key.buy
            )
            guard read == id, key == fundsKey, config == settings.settings, !Task.isCancelled,
                  draft.matches(result, multisig: target.multisig) else { return }
            balance = result
        } catch {
            guard read == id, key == fundsKey, !Task.isCancelled else { return }
            issue = ProposalCreationSession.explain(error)
        }
    }

    private func updateQuotes() async {
        guard let id = candidates.token, let expected = input else { return }
        let client = JupiterBuildClient()
        while active && !Task.isCancelled && candidates.token == id && expected == input {
            await candidates.fetch(expected, token: id, client: client)
            guard candidates.token == id, !Task.isCancelled else { return }
            do { try await Task.sleep(for: .seconds(15)) } catch { return }
        }
    }

    private var vaultSection: some View {
        Section {
            HStack {
                Menu {
                    let known = Set((overview?.snapshot.vaults ?? []).compactMap { UInt8(exactly: $0.index) })
                    ForEach(known.union([0]).sorted(), id: \.self) { index in
                        Button("Vault \(index)") { draft.vault = String(index) }
                    }
                } label: {
                    Label("Vault", systemImage: "building.columns")
                        .font(.headline).frame(minHeight: TreasuryStyle.target)
                }
                Spacer()
                TextField("0–255", text: $draft.vault)
                    .keyboardType(.numberPad).multilineTextAlignment(.trailing)
                    .frame(minWidth: 90, minHeight: TreasuryStyle.target)
                    .accessibilityLabel("Vault index, zero through 255")
                    .kitTestId("swap-vault")
            }
            if draft.index == nil {
                Text("Enter a vault number from 0 through 255.").foregroundStyle(TreasuryStyle.muted)
            } else if checking {
                ProgressView("Checking both providers…")
            } else if let issue {
                Text(issue).font(.subheadline)
                Button("Check balance again") { Task { await refreshBalance() } }
                Button("RPC settings") { nav.open("settings") }
            } else if let balance {
                DisclosureGroup(KitTime.shortKey(balance.vault)) {
                    ReviewKey("Vault address", balance.vault)
                    ReviewKey("Vault SOL", SendAmount.sol(balance.native))
                    ReviewKey("Required before swap", SendAmount.sol(balance.requiredSOL))
                    if balance.wrapping {
                        Text("Wrapping SOL needs \(SendAmount.sol(balance.accountRent)) for an account. Its rent returns when the account closes.")
                    }
                    if balance.opensDestination {
                        Text("A new \(draft.buy.rawValue) account keeps \(SendAmount.sol(balance.accountRent)) in rent.")
                    }
                }
                .font(.subheadline)
                if balance.needsMoreSOL {
                    Label("Add \(SendAmount.sol(balance.requiredSOL - balance.native)) to this vault for reserves and account rent.",
                          systemImage: "exclamationmark.triangle")
                }
            }
        } footer: {
            Text("Choose a known vault or enter its number. A member pays the separate proposal fee.")
        }
    }

    private var exchangeSection: some View {
        Section {
            Picker("Sell", selection: Binding(get: { draft.sell }, set: { draft.changeSource($0) })) {
                ForEach(SwapAsset.allCases, id: \.self) { asset in
                    Text(asset.rawValue).tag(asset)
                }
            }
            .kitTestId("swap-sell")
            TextField("0", text: $draft.amount)
                .keyboardType(.decimalPad)
                .font(.largeTitle.weight(.semibold).monospacedDigit())
                .focused($editing)
                .frame(minHeight: TreasuryStyle.target)
                .accessibilityLabel("Amount to sell in \(draft.sell.rawValue)")
                .kitTestId("swap-amount")
            if let balance {
                SwapBalanceRow(draft: $draft, funds: balance, separator: separator, valid: input != nil)
            }
            Button {
                editing = false
                draft.reverse()
            } label: {
                Label("Reverse pair", systemImage: "arrow.up.arrow.down")
                    .frame(minHeight: TreasuryStyle.target)
            }
            .kitTestId("swap-reverse")
            Picker("Receive", selection: $draft.buy) {
                ForEach(draft.destinations, id: \.self) { asset in
                    Text(asset.rawValue).tag(asset)
                }
            }
            .kitTestId("swap-buy")
        } footer: {
            Text("Supported pairs use SOL, wrapped SOL, USDC and USDT. Native and wrapped SOL have different balances.")
        }
    }

    private var detailsSection: some View {
        Section {
            Picker("Maximum slippage", selection: $draft.slippage) {
                if draft.slippage == 0 { Text("Choose").tag(UInt16(0)) }
                ForEach(SwapInput.slippageChoices, id: \.self) { value in
                    Text(SwapCopy.percent(value)).tag(value)
                }
            }
            .kitTestId("swap-slippage")
            if draft.slippage == 0 {
                Text("Choose a new maximum slippage. The site used a different setting.").font(.subheadline)
            }
            if draft.slippage >= 100 {
                Label("A larger tolerance lowers your protected minimum.", systemImage: "exclamationmark.triangle")
                    .font(.subheadline)
            }
            DisclosureGroup("Token identities") {
                ReviewKey("Sell · \(draft.sell.rawValue)", draft.sell.mint)
                ReviewKey("Receive · \(draft.buy.rawValue)", draft.buy.mint)
            }
        } footer: {
            Text("Get quote shares this vault address, pair, amount and slippage with Jupiter. A quote refreshes every 15 seconds while this form is active.")
        }
    }

    private var actions: some View {
        Section {
            if let problem = candidates.issue {
                Text(problem).font(.subheadline).fixedSize(horizontal: false, vertical: true)
            }
            if candidates.loading { ProgressView("Checking route…") }
            Button {
                editing = false
                candidates.request()
            } label: {
                Label(candidates.quote == nil ? "Get quote" : "Refresh quote", systemImage: "arrow.clockwise")
                    .font(.headline).frame(maxWidth: .infinity, minHeight: TreasuryStyle.target)
            }
            .buttonStyle(.bordered)
            .disabled(input == nil || candidates.loading || !active)
            .kitTestId("swap-quote")
            if creator == nil {
                Button("Connect a wallet to propose") { nav.open("connect") }
                    .frame(minHeight: TreasuryStyle.target)
            } else if let quote = candidates.quote {
                TimelineView(.periodic(from: quote.started, by: 1)) { tick in
                    Button {
                        guard active, !tracker.blocked, !tracker.checking, let input else { return }
                        editing = false
                        candidates.present(input, context: .live)
                    } label: {
                        Text("Review swap proposal").font(.headline)
                            .frame(maxWidth: .infinity, minHeight: TreasuryStyle.target)
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(TreasuryStyle.solid)
                    .disabled(!active || tracker.blocked || tracker.checking || candidates.loading ||
                              input != quote.input || !quote.isFresh(at: tick.date))
                    .kitTestId("swap-review")
                }
            }
        } footer: {
            Text("A proposal needs member approval and a second review at execution. The protected amount stays fixed while the price can change.")
        }
        .listRowBackground(Color.clear)
    }

    private var recoverySection: some View {
        Section("Earlier proposal") {
            if let message = tracker.message { Text(message).font(.subheadline) }
            if let signature = tracker.entry?.signature {
                ReviewKey("Creation signature", signature)
                Link("View transaction", destination: SignRules.explorerTransactionURL(signature))
                    .frame(minHeight: TreasuryStyle.target)
            }
            if tracker.blocked {
                Button("Check status") { recovery = UUID() }
                    .disabled(tracker.checking).frame(minHeight: TreasuryStyle.target)
            }
            if let entry = tracker.confirmed {
                Button("Open proposal") { nav.open("proposal/\(target.multisig)/\(entry.index)") }
                    .frame(minHeight: TreasuryStyle.target)
            }
        }
    }
}
