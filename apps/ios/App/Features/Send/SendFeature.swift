import ChainCore
import SwiftUI

struct SendFeature: Feature {
    var route: String { "send" }
    var title: String { "New transfer" }
    var placement: Placement { .pushed }
    var screenId: String { "send" }

    func screen(_ args: RouteArgs, _ nav: ShellNavigator) -> some View {
        TreasurySurface(nav: nav) { data in
            if let target = data.target {
                SendForm(multisig: target.multisig, overview: data.overview, args: args, nav: nav)
                    .id(target.multisig)
            }
        }
    }
}

private enum SendSheet: Identifiable {
    case select, contacts(UUID), scanner(UUID), save(String), review(VaultPaymentRequest, SendDraft)
    var id: String {
        switch self {
        case .select: return "select"
        case .contacts(let row): return "contacts-" + row.uuidString
        case .scanner(let row): return "scanner-" + row.uuidString
        case .save: return "save"
        case .review: return "review"
        }
    }
}

private struct SendForm: View {
    let multisig: String
    let overview: SquadronOverview?
    let nav: ShellNavigator
    @ObservedObject private var identity = IdentityStore.shared
    @ObservedObject private var settings = SettingsStore.shared
    @ObservedObject private var book = SendAddressBook.shared
    @StateObject private var tracker = PendingCreationTracker()
    @Environment(\.proposalHandoffAllowed) private var handoffAllowed
    @Environment(\.locale) private var locale

    @State private var selected: SendSelection?
    @State private var balance: VaultTransferBalance?
    @State private var issue: String?
    @State private var loading = false
    @State private var refreshID = UUID()
    @State private var recoveryID = UUID()
    @State private var draft: SendDraft
    @State private var sheet: SendSheet?
    @FocusState private var focus: Field?

    private enum Field: Hashable { case amount(UUID), recipient(UUID), memo }

    init(multisig: String, overview: SquadronOverview?, args: RouteArgs, nav: ShellNavigator) {
        self.multisig = multisig
        self.overview = overview
        self.nav = nav
        _selected = State(initialValue: try? SendSelection.parse(
            vault: args.optional("vault") ?? "0", mint: args.optional("mint") ?? "SOL"
        ))
        _draft = State(initialValue: SendDraft(recipient: args["recipient"]))
    }

    private var label: String { selected.map { SendSelection.label($0.mint) } ?? "Choose asset" }
    private var creator: String? { identity.mode.canSign ? identity.mode.key : nil }
    private var decimalSeparator: String { locale.decimalSeparator ?? "." }

    private var request: VaultPaymentRequest? {
        guard !loading, let creator, let selected, let balance, !tracker.blocked, !tracker.checking,
              draft.lines.allSatisfy({ draft.issue(for: $0, multisig: multisig, balance: balance) == nil }),
              (try? selected.verify(balance, in: overview)) != nil else { return nil }
        return try? draft.request(balance: balance, creator: creator, separator: decimalSeparator)
    }

    private struct RecoveryKey: Equatable {
        let creator: String?
        let active: Bool
        let id: UUID
    }

    var body: some View {
        Form {
            if tracker.message != nil || tracker.entry != nil { pendingSection }
            assetSection
            ForEach($draft.lines) { $line in
                paymentSection($line)
            }
            recipientsFooter
            memoSection
            reviewSection
        }
        .treasuryList()
        .navigationBarTitleDisplayMode(.inline)
        .scrollDismissesKeyboard(.interactively)
        .toolbar {
            ToolbarItemGroup(placement: .keyboard) {
                Spacer()
                Button("Done") { focus = nil }
            }
        }
        .task(id: refreshID) { await refreshBalance() }
        .onChange(of: settings.settings) { _ in
            balance = nil
            refreshID = UUID()
            recoveryID = UUID()
        }
        .task(id: RecoveryKey(creator: creator, active: handoffAllowed && sheet == nil, id: recoveryID)) {
            guard handoffAllowed, sheet == nil else { return }
            await tracker.refresh(multisig: multisig, creator: creator, settings: settings.settings)
        }
        .refreshable { await refreshBalance() }
        .sheet(item: $sheet) { item in
            switch item {
            case .select:
                SendAssetPicker(multisig: multisig, overview: overview, selection: selected) { choice in
                    if choice != selected { draft.resetAmounts() }
                    selected = choice
                    balance = nil
                    refreshID = UUID()
                }
            case .contacts(let row):
                NavigationStack {
                    SendContactList(multisig: multisig, snapshot: overview?.snapshot, picking: true) { contact in
                        draft.setRecipient(contact.address, for: row)
                    }
                }
            case .scanner(let row):
                QRScannerSheet(title: "Scan recipient") { value in
                    sheet = nil
                    draft.setRecipient(SendContact.scannedAddress(value), for: row)
                } onClose: { sheet = nil }
            case .save(let address):
                SendContactEditor(multisig: multisig, address: address)
            case .review(let input, let shown):
                NativeProposalReview(payments: input, isCurrent: { draft == shown && request == input }) { outcome in
                    switch outcome {
                    case .submitted(_, let index, _):
                        sheet = nil
                        draft = SendDraft()
                        nav.back()
                        nav.open("proposals")
                        nav.open("proposal/\(multisig)/\(index)")
                    case .pending:
                        sheet = nil
                        draft.resetAmounts()
                        recoveryID = UUID()
                    case .failed:
                        refreshID = UUID()
                    case .cancelled:
                        break
                    }
                }
            }
        }
    }

    private func refreshBalance() async {
        let token = refreshID
        let config = settings.settings
        balance = nil
        issue = nil
        guard let selected else {
            issue = "Choose a valid vault and asset."
            return
        }
        loading = true
        defer { if token == refreshID { loading = false } }
        do {
            let rpc = try LiveChainComposition.makeRpcClient(settings: config)
            let fresh = try await VaultProposalComposer(rpc: rpc).balance(
                multisig: multisig, vaultIndex: selected.vaultIndex, mint: selected.mint
            )
            try selected.verify(fresh, in: overview)
            guard token == refreshID, !Task.isCancelled, config == settings.settings else { return }
            balance = fresh
        } catch {
            guard token == refreshID, !Task.isCancelled else { return }
            issue = ProposalCreationSession.explain(error)
        }
    }

    private func present(_ next: SendSheet) {
        focus = nil
        sheet = next
    }

    private var assetSection: some View {
        Section {
            Button { present(.select) } label: {
                HStack(spacing: TreasuryStyle.gap) {
                    Image(systemName: "building.columns")
                        .frame(width: TreasuryStyle.target, height: TreasuryStyle.target)
                        .background(TreasuryStyle.wash, in: Circle())
                    VStack(alignment: .leading, spacing: TreasuryStyle.gap) {
                        Text(selected.map { "Vault \($0.vaultIndex)" } ?? "Choose vault")
                            .font(.headline).foregroundStyle(.primary)
                        if let balance {
                            Text(KitTime.shortKey(balance.vault)).font(.caption.monospaced())
                                .foregroundStyle(TreasuryStyle.muted)
                        }
                    }
                    Spacer()
                    Text(label).font(.headline)
                    Image(systemName: "chevron.up.chevron.down").font(.caption)
                }
                .frame(minHeight: TreasuryStyle.target)
                .contentShape(Rectangle())
            }
            .kitTestId("send-asset")
            if let balance {
                VStack(alignment: .leading, spacing: TreasuryStyle.gap) {
                    Text("\(balance.availableText) \(label) available")
                        .font(.subheadline.weight(.semibold).monospacedDigit())
                        .fixedSize(horizontal: false, vertical: true)
                    if balance.mint != "SOL" { ReviewKey("Mint", balance.mint) }
                }
            } else if loading {
                ProgressView("Checking balance…")
            } else if let issue {
                Text(issue).foregroundStyle(TreasuryStyle.muted)
                Button("Refresh balance") { refreshID = UUID() }.frame(minHeight: TreasuryStyle.target)
            }
        } footer: {
            if let balance, balance.mint == "SOL" {
                Text("The available balance leaves \(SendAmount.sol(balance.reserveLamports)) in the vault.")
            }
        }
    }

    private func paymentSection(_ row: Binding<SendDraft.Line>) -> some View {
        let line = row.wrappedValue
        let number = (draft.lines.firstIndex { $0.id == line.id } ?? 0) + 1
        let suffix = number == 1 ? "" : "-\(number)"
        return Section {
            amountField(row, number: number, suffix: suffix)
            TextField("Wallet or vault address", text: row.recipient, axis: .vertical)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .font(.body.monospaced())
                .lineLimit(2...4)
                .focused($focus, equals: .recipient(line.id))
                .frame(minHeight: TreasuryStyle.target)
                .onChange(of: line.recipient) { value in
                    if !value.isEmpty && line.scanIssue { row.scanIssue.wrappedValue = false }
                }
                .accessibilityLabel(draft.grouped ? "Address for recipient \(number)" : "Recipient address")
                .kitTestId("send-recipient" + suffix)
            if let warning = draft.issue(for: line, multisig: multisig, balance: balance) {
                Label(warning, systemImage: "exclamationmark.circle").foregroundStyle(.red)
                    .fixedSize(horizontal: false, vertical: true)
            } else if !line.key.isEmpty {
                if let known = (try? book.contacts(in: multisig))?.first(where: { $0.address == line.key }) {
                    Label(known.name, systemImage: "person.crop.circle").foregroundStyle(TreasuryStyle.accent)
                } else {
                    Button("Save to address book") { present(.save(line.key)) }.frame(minHeight: TreasuryStyle.target)
                }
            }
            ViewThatFits(in: .horizontal) {
                HStack { recipientButtons(line.id) }
                VStack(alignment: .leading) { recipientButtons(line.id) }
            }
            .buttonStyle(.borderless)
        } header: {
            HStack {
                Text(draft.grouped ? "Recipient \(number)" : "Recipient")
                if draft.grouped {
                    Spacer()
                    Button(role: .destructive) {
                        focus = nil
                        draft.remove(line.id)
                    } label: {
                        Label("Remove", systemImage: "minus.circle")
                            .font(.subheadline).textCase(nil)
                            .frame(minHeight: TreasuryStyle.target)
                    }
                    .buttonStyle(.borderless)
                    .accessibilityLabel("Remove recipient \(number)")
                    .kitTestId("send-remove-\(number)")
                }
            }
        }
    }

    private func amountField(_ row: Binding<SendDraft.Line>, number: Int, suffix: String) -> some View {
        let line = row.wrappedValue
        return VStack(alignment: .leading, spacing: TreasuryStyle.gap) {
            HStack {
                TextField("0", text: row.amount)
                    .keyboardType(.decimalPad)
                    .font((draft.grouped ? Font.title2 : Font.largeTitle).weight(.semibold).monospacedDigit())
                    .focused($focus, equals: .amount(line.id))
                    .frame(minHeight: TreasuryStyle.target)
                    .accessibilityLabel(draft.grouped ? "Amount in \(label) for recipient \(number)" : "Amount in \(label)")
                    .submitLabel(.next)
                    .onSubmit { focus = .recipient(line.id) }
                    .kitTestId("send-amount" + suffix)
                Text(label).font(.headline).foregroundStyle(TreasuryStyle.muted)
            }
            if let balance {
                let available = draft.available(for: line, balance: balance, separator: decimalSeparator)
                if draft.grouped {
                    Button {
                        fill(row, units: available, balance: balance)
                    } label: {
                        Text("Use remaining \(VaultTransferAmount.format(available, decimals: balance.decimals)) \(label)")
                            .font(.subheadline.weight(.medium).monospacedDigit())
                            .frame(minHeight: TreasuryStyle.target)
                    }
                    .buttonStyle(.borderless)
                    .disabled(available == 0)
                } else {
                    HStack(spacing: TreasuryStyle.gap) {
                        ForEach([25, 50, 75, 100], id: \.self) { percent in
                            let units = SendAmount.fraction(of: available, percent: percent)
                            Button { fill(row, units: units, balance: balance) } label: {
                                Text(percent == 100 ? "Max" : "\(percent)%")
                                    .font(.subheadline.weight(.semibold))
                                    .frame(maxWidth: .infinity, minHeight: TreasuryStyle.target)
                                    .background(TreasuryStyle.wash, in: RoundedRectangle(cornerRadius: TreasuryStyle.radius))
                            }
                            .buttonStyle(.plain)
                            .foregroundStyle(TreasuryStyle.accent)
                            .disabled(units == 0)
                        }
                    }
                }
                if !line.amount.isEmpty {
                    let raw = line.raw(decimals: balance.decimals, separator: decimalSeparator)
                    if raw == nil {
                        Text("Use a positive amount with up to \(balance.decimals) decimal places.").foregroundStyle(.red)
                    } else if let raw, raw > balance.available {
                        Text("Amount exceeds the available balance.").foregroundStyle(.red)
                    }
                }
            }
        }
    }

    private func fill(_ row: Binding<SendDraft.Line>, units: UInt64, balance: VaultTransferBalance) {
        let text = VaultTransferAmount.format(units, decimals: balance.decimals)
        row.amount.wrappedValue = decimalSeparator == "," ? text.replacingOccurrences(of: ".", with: ",") : text
        focus = nil
    }

    @ViewBuilder private func recipientButtons(_ row: UUID) -> some View {
        Button { present(.contacts(row)) } label: {
            Label("Address book", systemImage: "person.2").frame(minHeight: TreasuryStyle.target)
        }
        Spacer(minLength: TreasuryStyle.gap)
        Button { present(.scanner(row)) } label: {
            Label("Scan", systemImage: "qrcode.viewfinder").frame(minHeight: TreasuryStyle.target)
        }
    }

    private var recipientsFooter: some View {
        Section {
            if draft.canAdd {
                Button {
                    if let id = draft.add() { focus = .amount(id) }
                } label: {
                    Label("Add recipient", systemImage: "plus.circle.fill")
                        .frame(minHeight: TreasuryStyle.target)
                }
                .kitTestId("send-add-recipient")
            }
            if draft.grouped, let balance {
                switch Result(catching: { try draft.total(balance: balance, separator: decimalSeparator) }) {
                case .success(.some(let total)):
                    let remaining = VaultTransferAmount.format(balance.available - total, decimals: balance.decimals)
                    VStack(alignment: .leading, spacing: TreasuryStyle.gap) {
                        Text("Payment total").font(.subheadline.weight(.medium)).foregroundStyle(TreasuryStyle.muted)
                        Text("\(VaultTransferAmount.format(total, decimals: balance.decimals)) \(label)")
                            .font(.title2.weight(.semibold).monospacedDigit())
                            .fixedSize(horizontal: false, vertical: true)
                        Text("\(remaining) \(label) available after payments")
                            .font(.subheadline.monospacedDigit()).foregroundStyle(TreasuryStyle.muted)
                    }
                    .kitTestId("send-payment-total")
                case .success(.none):
                    Text("Enter every amount to see the total.").foregroundStyle(TreasuryStyle.muted)
                case .failure:
                    Label("Together these payments exceed the available balance.", systemImage: "exclamationmark.circle")
                        .foregroundStyle(.red)
                }
            }
        } footer: {
            if draft.grouped {
                Text("Up to \(VaultPaymentRequest.maximum) recipients in one proposal. Any new token account rent appears separately in review.")
            }
        }
    }

    private var memoSection: some View {
        Section {
            TextField("Memo (optional)", text: $draft.memo)
                .focused($focus, equals: .memo)
                .submitLabel(.done)
                .frame(minHeight: TreasuryStyle.target)
            if !draft.validMemo { Text("Use one line with up to 128 bytes.").foregroundStyle(.red) }
        } footer: {
            Text("Memos are public on Solana.")
        }
    }

    private var reviewSection: some View {
        Section {
            if creator == nil {
                Button("Connect a wallet") { nav.open("connect") }
                    .frame(maxWidth: .infinity, minHeight: TreasuryStyle.target)
                    .buttonStyle(.borderedProminent).tint(TreasuryStyle.solid)
            } else {
                Button {
                    if let request { present(.review(request, draft)) }
                } label: {
                    Text(draft.grouped ? "Review \(draft.lines.count) payments" : "Review transfer").font(.headline)
                        .frame(maxWidth: .infinity, minHeight: TreasuryStyle.target)
                }
                .buttonStyle(.borderedProminent)
                .tint(TreasuryStyle.solid)
                .disabled(request == nil || !handoffAllowed)
                .kitTestId("send-review")
            }
        } footer: {
            Text(draft.grouped
                ? "One signature proposes all payments together. Funds move only after approval and execution."
                : "Propose the transfer for member approval. Funds move only after execution.")
        }
        .listRowBackground(Color.clear)
    }

    private var pendingSection: some View {
        Section {
            if let message = tracker.message { Text(message).font(.subheadline) }
            if let signature = tracker.entry?.signature {
                Link("View transaction", destination: SignRules.explorerTransactionURL(signature))
                    .frame(minHeight: TreasuryStyle.target)
            }
            if tracker.blocked {
                Button("Check status") { recoveryID = UUID() }.disabled(tracker.checking)
                    .frame(minHeight: TreasuryStyle.target)
            }
            if let entry = tracker.confirmed {
                Button("Open proposal") { nav.open("proposal/\(multisig)/\(entry.index)") }
                    .frame(minHeight: TreasuryStyle.target)
            }
        }
    }
}
