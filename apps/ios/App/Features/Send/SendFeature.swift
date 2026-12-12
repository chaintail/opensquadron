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
    case select, contacts, scanner, save(String), review(VaultTransferRequest)
    var id: String {
        switch self {
        case .select: return "select"
        case .contacts: return "contacts"
        case .scanner: return "scanner"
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
    @State private var recipient: String
    @State private var amount = ""
    @State private var memo = ""
    @State private var sheet: SendSheet?
    @State private var scanIssue = false
    @FocusState private var focus: Field?

    private enum Field { case amount, recipient, memo }

    init(multisig: String, overview: SquadronOverview?, args: RouteArgs, nav: ShellNavigator) {
        self.multisig = multisig
        self.overview = overview
        self.nav = nav
        _selected = State(initialValue: try? SendSelection.parse(
            vault: args.optional("vault") ?? "0", mint: args.optional("mint") ?? "SOL"
        ))
        _recipient = State(initialValue: args["recipient"])
    }

    private var label: String { selected.map { SendSelection.label($0.mint) } ?? "Choose asset" }
    private var key: String { recipient.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var known: SendContact? {
        (try? book.contacts(in: multisig))?.first(where: { $0.address == key })
    }
    private var validRecipient: Bool {
        SendContact.validAddress(key) && key != multisig && key != balance?.vault && key != selected?.mint
    }

    private var creator: String? { identity.mode.canSign ? identity.mode.key : nil }
    private var decimalSeparator: String { locale.decimalSeparator ?? "." }
    private var decimal: String { SendAmount.canonical(amount, separator: decimalSeparator) }
    private var raw: UInt64? {
        guard let balance else { return nil }
        return try? VaultTransferAmount.parse(decimal, decimals: balance.decimals)
    }

    private var normalizedMemo: String { memo.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var validMemo: Bool {
        normalizedMemo.utf8.count <= 128 && normalizedMemo.rangeOfCharacter(from: .controlCharacters) == nil
    }

    private var request: VaultTransferRequest? {
        guard !loading, !scanIssue, let creator, let selected, let balance, let raw, raw <= balance.available,
              validRecipient, validMemo, !tracker.blocked, !tracker.checking,
              (try? selected.verify(balance, in: overview)) != nil else { return nil }
        return VaultTransferRequest(
            balance: balance, creator: creator, recipient: key, amount: decimal,
            memo: normalizedMemo.isEmpty ? nil : normalizedMemo
        )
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
            recipientSection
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
        .task(id: RecoveryKey(creator: creator, active: handoffAllowed && sheet == nil, id: recoveryID)) {
            guard handoffAllowed, sheet == nil else { return }
            await tracker.refresh(multisig: multisig, creator: creator, settings: settings.settings)
        }
        .refreshable { await refreshBalance() }
        .sheet(item: $sheet) { item in
            switch item {
            case .select:
                SendAssetPicker(multisig: multisig, overview: overview, selection: selected) { choice in
                    if choice != selected { amount = "" }
                    selected = choice
                    balance = nil
                    refreshID = UUID()
                }
            case .contacts:
                NavigationStack {
                    SendContactList(multisig: multisig, snapshot: overview?.snapshot, picking: true) { contact in
                        recipient = contact.address
                        scanIssue = false
                    }
                }
            case .scanner:
                QRScannerSheet(title: "Scan recipient") { value in
                    sheet = nil
                    guard let address = SendContact.scannedAddress(value) else {
                        recipient = ""
                        scanIssue = true
                        return
                    }
                    recipient = address
                    scanIssue = false
                } onClose: { sheet = nil }
            case .save(let address):
                SendContactEditor(multisig: multisig, address: address)
            case .review(let input):
                NativeProposalReview(input: input) { outcome in
                    switch outcome {
                    case .submitted(_, let index, _):
                        sheet = nil
                        amount = ""
                        memo = ""
                        nav.back()
                        nav.open("proposals")
                        nav.open("proposal/\(multisig)/\(index)")
                    case .pending:
                        sheet = nil
                        amount = ""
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
            VStack(alignment: .leading, spacing: TreasuryStyle.inset) {
                TextField("0", text: $amount)
                    .keyboardType(.decimalPad)
                    .font(.largeTitle.weight(.semibold).monospacedDigit())
                    .focused($focus, equals: .amount)
                    .frame(minHeight: TreasuryStyle.target)
                    .accessibilityLabel("Amount in \(label)")
                    .submitLabel(.next)
                    .onSubmit { focus = .recipient }
                    .kitTestId("send-amount")
                if let balance {
                    Text("\(balance.availableText) \(label) available")
                        .font(.subheadline.monospacedDigit())
                        .foregroundStyle(TreasuryStyle.muted)
                        .fixedSize(horizontal: false, vertical: true)
                    HStack(spacing: TreasuryStyle.gap) {
                        ForEach([25, 50, 75, 100], id: \.self) { percent in
                            let units = SendAmount.fraction(of: balance.available, percent: percent)
                            Button {
                                let text = VaultTransferAmount.format(units, decimals: balance.decimals)
                                amount = decimalSeparator == "," ? text.replacingOccurrences(of: ".", with: ",") : text
                                focus = nil
                            } label: {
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
                    if !amount.isEmpty, raw == nil {
                        Text("Use a positive amount with up to \(balance.decimals) decimal places.").foregroundStyle(.red)
                    } else if let raw, raw > balance.available {
                        Text("Amount exceeds the available balance.").foregroundStyle(.red)
                    }
                } else if loading {
                    ProgressView("Checking balance…")
                } else if let issue {
                    Text(issue).foregroundStyle(TreasuryStyle.muted)
                    Button("Refresh balance") { refreshID = UUID() }.frame(minHeight: TreasuryStyle.target)
                }
            }
            if let balance, balance.mint != "SOL" { ReviewKey("Mint", balance.mint) }
        } footer: {
            if let balance, balance.mint == "SOL" {
                Text("The available balance leaves \(SendAmount.sol(balance.reserveLamports)) in the vault.")
            }
        }
    }

    private var recipientSection: some View {
        Section {
            TextField("Wallet or vault address", text: $recipient, axis: .vertical)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .font(.body.monospaced())
                .lineLimit(2...4)
                .focused($focus, equals: .recipient)
                .frame(minHeight: TreasuryStyle.target)
                .onChange(of: recipient) { value in if !value.isEmpty { scanIssue = false } }
                .kitTestId("send-recipient")
            if scanIssue {
                Text("Scan a plain Solana address. Payment links with extra details are unsupported.")
                    .foregroundStyle(.red)
            } else if !key.isEmpty && !validRecipient {
                Text(ContactError.invalidAddress.localizedDescription).foregroundStyle(.red)
            } else if let known {
                Label(known.name, systemImage: "person.crop.circle").foregroundStyle(TreasuryStyle.accent)
            } else if validRecipient {
                Button("Save to address book") { present(.save(key)) }.frame(minHeight: TreasuryStyle.target)
            }
            ViewThatFits(in: .horizontal) {
                HStack { recipientButtons }
                VStack(alignment: .leading) { recipientButtons }
            }
            .buttonStyle(.borderless)
        } header: { Text("Recipient") }
    }

    @ViewBuilder private var recipientButtons: some View {
        Button { present(.contacts) } label: {
            Label("Address book", systemImage: "person.2").frame(minHeight: TreasuryStyle.target)
        }
        Spacer(minLength: TreasuryStyle.gap)
        Button { present(.scanner) } label: {
            Label("Scan", systemImage: "qrcode.viewfinder").frame(minHeight: TreasuryStyle.target)
        }
    }

    private var memoSection: some View {
        Section {
            TextField("Memo (optional)", text: $memo)
                .focused($focus, equals: .memo)
                .submitLabel(.done)
                .frame(minHeight: TreasuryStyle.target)
            if !validMemo { Text("Use one line with up to 128 bytes.").foregroundStyle(.red) }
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
                    if let request { present(.review(request)) }
                } label: {
                    Text("Review transfer").font(.headline)
                        .frame(maxWidth: .infinity, minHeight: TreasuryStyle.target)
                }
                .buttonStyle(.borderedProminent)
                .tint(TreasuryStyle.solid)
                .disabled(request == nil || !handoffAllowed)
                .kitTestId("send-review")
            }
        } footer: {
            Text("Propose the transfer for member approval. Funds move only after execution.")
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
