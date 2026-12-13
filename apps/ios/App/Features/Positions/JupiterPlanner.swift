import ChainCore
import SwiftUI

/// Entry always belongs to the selected squadron. Only the overview's vault
/// numbers populate the menu. Every amount below comes from the RPC pair.
struct JupiterPlanner: View {
    let trip: PositionTrip
    let vaults: [UInt8]
    let visit: (String) -> Void
    @ObservedObject private var identity = IdentityStore.shared
    @ObservedObject private var settings = SettingsStore.shared
    @ObservedObject private var proposals = ProposalsStore.shared
    @ObservedObject private var squads = SquadronsStore.shared
    @StateObject private var check = PositionCheck()
    @StateObject private var recovery = PendingCreationTracker()
    @Environment(\.proposalHandoffAllowed) private var handoff
    @Environment(\.dismiss) private var dismiss
    @FocusState private var editing: Bool
    @State private var page: JupiterMode
    @State private var vault: String
    @State private var draft = PositionDraft()
    @State private var retry = UUID()

    init(trip: PositionTrip, vaults: [UInt8], visit: @escaping (String) -> Void) {
        self.trip = trip
        self.vaults = vaults
        self.visit = visit
        _page = State(initialValue: trip.mode)
        _vault = State(initialValue: String(trip.vault))
    }

    private var creator: String? { identity.mode.canSign ? identity.mode.key : nil }
    private var current: Bool { trip.multisig == squads.currentMultisig }
    private var active: Bool { current && handoff && check.review == nil && !editing }
    private var key: PositionReadKey {
        PositionReadKey(mode: page, index: PositionDraft.vaultIndex(vault), multisig: trip.multisig,
                        settings: settings.settings, identity: identity.mode, scope: proposals.scopeID, live: active, retry: retry)
    }

    var body: some View {
        NavigationStack {
            List {
                if !current {
                    Text("The selected squadron changed. Close this check and start again.")
                } else {
                    header
                    if recovery.message != nil || recovery.blocked || recovery.confirmed != nil { previous }
                    if key.index == nil {
                        Text("Enter a vault index from 0 through 255.")
                    } else if editing {
                        Text("Tap Done to check this vault.")
                    } else if check.key == key {
                        if check.busy {
                            ProgressView(check.desk == nil ? "Checking both providers…" : "Checking proposals and keeper requests…")
                        }
                        if let issue = check.issue {
                            issueSection(issue)
                        } else if let inventory = check.inventory {
                            inventorySection(inventory)
                        } else if let desk = check.desk {
                            if let reason = check.conflict { issueSection(reason) }
                            trading(desk)
                        }
                    } else if active {
                        ProgressView("Checking the vault…")
                    }
                }
            }
            .treasuryList()
            .navigationTitle(page.title)
            .navigationBarTitleDisplayMode(.inline)
            .scrollDismissesKeyboard(.interactively)
            .refreshable { if active { retry = UUID() } }
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Done") { dismiss() }
                }
                ToolbarItem(placement: .primaryAction) {
                    Button { retry = UUID() } label: {
                        Image(systemName: "arrow.clockwise").frame(minWidth: 44, minHeight: 44)
                    }
                    .accessibilityLabel("Check vault again")
                    .disabled(!active || check.busy)
                }
                ToolbarItemGroup(placement: .keyboard) {
                    Spacer()
                    Button("Done") { editing = false }
                }
            }
        }
        .tint(TreasuryStyle.accent)
        .task(id: key) {
            let query = key
            guard check.review == nil else { return }
            await check.load(query)
        }
        .task(id: key) {
            let query = key
            guard query.live else { return }
            await recovery.refresh(multisig: query.multisig, creator: creator, settings: query.settings)
        }
        .sheet(item: $check.review, onDismiss: {
            check.reset()
            retry = UUID()
        }) { ticket in
            NativeProposalReview(jupiter: ticket.request, isCurrent: {
                check.review?.id == ticket.id && ticket.matches(.live, draft: draft)
            }) { outcome in
                check.review = nil
                guard ticket.matches(.live, draft: draft) else { return }
                switch outcome {
                case .submitted(_, let index, _): visit("proposal/\(trip.multisig)/\(index)")
                case .pending: retry = UUID()
                case .failed, .cancelled: break
                }
            }
        }
    }

    private var header: some View {
        Section {
            if case .close(let target) = page {
                Label("Full close · Vault \(target.vaultIndex)", systemImage: "arrow.down.right.circle")
                    .font(.headline)
                Text("Check the open position again and set the price limit. A keeper processes the request after execution.")
                    .font(.subheadline)
                ReviewKey("Position", target.account)
                if trip.mode == .inventory {
                    Button("Back to vault positions") { change(.inventory) }
                        .frame(minHeight: TreasuryStyle.target)
                }
            } else {
                if page == .hedge {
                    Text("Compare holding SOL with opening a Jupiter short against part of that balance. You choose the share and leverage.")
                        .font(.subheadline)
                }
                HStack {
                    Menu {
                        ForEach(Set(vaults + [0]).sorted(), id: \.self) { index in
                            Button("Vault \(index)") { editing = false; vault = String(index) }
                        }
                    } label: {
                        Label("Vault", systemImage: "building.columns")
                            .frame(minHeight: TreasuryStyle.target)
                    }
                    Spacer()
                    TextField("0–255", text: $vault)
                        .keyboardType(.numberPad)
                        .multilineTextAlignment(.trailing)
                        .frame(minWidth: 96, minHeight: TreasuryStyle.target)
                        .focused($editing)
                        .accessibilityLabel("Vault index from zero to 255")
                        .kitTestId("position-vault")
                }
            }
            ReviewKey("Squadron", trip.multisig)
        } footer: {
            Text("Mainnet · Two independent RPC providers. These checks use vault accounts directly.")
        }
    }

    private func inventorySection(_ inventory: JupiterInventory) -> some View {
        Section {
            if inventory.positions.isEmpty {
                Text("No filled Jupiter positions in this vault. Keeper requests may still be pending.")
            }
            ForEach(inventory.positions) { row in
                VStack(alignment: .leading, spacing: TreasuryStyle.gap) {
                    Text("\(row.symbol) \(row.side.rawValue) · \(row.collateralUnit) collateral").font(.headline)
                    JupiterFigure("Notional", row.notionalUSD + " USD")
                    ReviewKey("Position", row.account)
                    if let target = row.target {
                        Button("Plan full close") { change(.close(target)) }
                            .frame(minHeight: TreasuryStyle.target)
                            .buttonStyle(.borderless)
                            .accessibilityHint("Check live terms for the \(row.symbol) \(row.side.rawValue).")
                            .kitTestId("position-direct-close-\(row.account)")
                    } else {
                        Text("USDT-backed shorts are view-only on this phone.")
                            .font(.subheadline)
                    }
                }
            }
            if !inventory.positions.contains(where: { $0.symbol == "SOL" }) {
                Button("Plan a SOL hedge") { change(.hedge) }.frame(minHeight: TreasuryStyle.target)
            } else {
                Text("A new SOL hedge is unavailable while this vault holds another SOL position.")
                    .font(.subheadline)
            }
            ReviewKey("Vault \(inventory.vaultIndex)", inventory.vault)
            ReviewKey("Confirmed slot", String(inventory.slot))
            webLink
        } header: {
            Text("Jupiter · \(inventory.positions.count) open")
        } footer: {
            Text("SOL, BTC and ETH longs and USDC or USDT shorts. Only filled account sizes appear here. Check proposals for pending requests.")
        }
    }

    @ViewBuilder
    private func trading(_ desk: JupiterDesk) -> some View {
        Section("Vault balances") {
            JupiterFigure("Native SOL", desk.heldSOL + " SOL")
            JupiterFigure("Available \(desk.target.collateralUnit)", "\(desk.tokens) \(desk.target.collateralUnit)")
            ReviewKey("Vault \(desk.target.vaultIndex)", desk.target.vault)
            JupiterSourceAge(desk: desk)
        }
        JupiterChoices(draft: $draft, opening: desk.target.opening)
        if desk.target.opening && !draft.selected {
            Text("Choose a share of vault SOL and the target leverage to see the collateral required.")
                .foregroundStyle(TreasuryStyle.muted).font(.subheadline)
        } else {
            switch Result(catching: { try draft.plan(desk) }) {
            case .failure(let error):
                Section { Text(ProposalCreationSession.explain(error)) }
            case .success(let plan):
                if desk.target.opening { JupiterScenario(plan: plan) }
                Section("Estimated terms") {
                    JupiterTermsSummary(desk: desk, economics: plan.economics,
                                        maximumPrice: plan.maximumPrice, limit: plan.limitPrice)
                }
                action(plan)
            }
        }
        Section {
            Button("Review proposals") { visit("proposals") }.frame(minHeight: TreasuryStyle.target)
            if page == .hedge {
                Button("Check positions in this vault") { change(.inventory) }.frame(minHeight: TreasuryStyle.target)
            }
        } footer: {
            Text("Approval and execution are separate. At execution the vault pays SOL for account rent. The final review shows the simulated cost and your wallet fee.")
        }
    }

    private func action(_ plan: JupiterPlan) -> some View {
        Section {
            if !plan.sufficientTokens {
                Text("This plan needs \(plan.economics.collateralUSD) USDC. The vault has \(plan.desk.tokens) USDC. Change the share or leverage to recalculate.")
                    .font(.subheadline.weight(.semibold))
            } else if let creator {
                if !plan.desk.proposers.contains(creator) {
                    Text("The connected wallet lacks permission to propose for this squadron.")
                } else if check.conflict == nil && !recovery.blocked {
                    TimelineView(.periodic(from: .now, by: 1)) { tick in
                        let now = KitTime.unixMs(tick.date)
                        if plan.isCurrent(now: now) {
                            VStack(alignment: .leading, spacing: TreasuryStyle.gap) {
                                Text("Review rechecks the price against this exact limit. It does not move the limit or sign anything.")
                                    .font(.footnote).foregroundStyle(TreasuryStyle.muted)
                                Button {
                                    check.begin(plan, key: key, draft: draft, environment: .live,
                                                now: KitTime.unixMs(Date()), blocked: recovery.blocked || recovery.checking)
                                } label: {
                                    Text("Review \(plan.desk.target.opening ? "hedge" : "close") proposal")
                                        .font(.headline)
                                        .frame(maxWidth: .infinity, minHeight: TreasuryStyle.target)
                                }
                                .buttonStyle(.borderedProminent)
                                .tint(TreasuryStyle.solid)
                                .disabled(!active || check.busy || recovery.checking)
                                .kitTestId("position-review")
                            }
                        } else {
                            Button("Plan expired · refresh prices") { retry = UUID() }
                                .frame(minHeight: TreasuryStyle.target)
                        }
                    }
                }
            } else {
                Text("Connect a member wallet to propose. You can explore the numbers here without signing.")
                Button("Connect wallet") { visit("connect") }.frame(minHeight: TreasuryStyle.target)
            }
        }
        .listRowBackground(Color.clear)
    }

    private func issueSection(_ reason: String) -> some View {
        Section {
            Label(reason, systemImage: "exclamationmark.triangle")
                .font(.subheadline).fixedSize(horizontal: false, vertical: true)
            Button("Check again") { retry = UUID() }.frame(minHeight: TreasuryStyle.target)
            Button("Review proposals") { visit("proposals") }.frame(minHeight: TreasuryStyle.target)
            Button("RPC settings") { visit("settings") }.frame(minHeight: TreasuryStyle.target)
            webLink
        } header: { Text("Proposal unavailable") }
    }

    @ViewBuilder private var webLink: some View {
        if let url = PositionTrip.website(trip.multisig) {
            Link("Review positions on the web", destination: url).frame(minHeight: TreasuryStyle.target)
        }
    }

    private var previous: some View {
        Section("Earlier proposal") {
            if let note = recovery.message { Text(note) }
            if let signature = recovery.entry?.signature {
                ReviewKey("Proposal creation signature", signature)
                Link("View transaction", destination: SignRules.explorerTransactionURL(signature))
                    .frame(minHeight: TreasuryStyle.target)
            }
            if recovery.blocked {
                Button("Check status") { retry = UUID() }.disabled(recovery.checking).frame(minHeight: TreasuryStyle.target)
            }
            if let confirmed = recovery.confirmed {
                Button("Open proposal #\(confirmed.index)") { visit("proposal/\(confirmed.multisig)/\(confirmed.index)") }
                    .frame(minHeight: TreasuryStyle.target)
            }
        }
    }

    private func change(_ next: JupiterMode) {
        draft = PositionDraft()
        page = next
        editing = false
    }
}
