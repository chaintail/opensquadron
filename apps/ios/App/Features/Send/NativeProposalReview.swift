import ChainCore
import SwiftUI

/// Present as a sheet. Importers supply a trusted navigation-origin snapshot and a
/// predicate that checks the live navigation again at each wallet boundary.
@MainActor
public struct NativeProposalReview: View {
    @StateObject private var session: ProposalCreationSession
    @Environment(\.dismiss) private var dismiss
    @Environment(\.proposalHandoffAllowed) private var handoffAllowed
    @State private var acknowledged = false
    @State private var delivered = false
    private let imported: Bool
    private let onResult: @MainActor (NativeProposalOutcome) -> Void

    public init(
        request: VaultProposalRequest, source: String,
        isCurrent: @escaping @MainActor () -> Bool = { true },
        onResult: @escaping @MainActor (NativeProposalOutcome) -> Void
    ) {
        _session = StateObject(wrappedValue: ProposalCreationSession(
            intent: .imported(request, source: source), isCurrent: isCurrent
        ))
        imported = true
        self.onResult = onResult
    }

    init(
        website: WebsiteRequest, source: String,
        walletHandoff: @escaping @MainActor (Bool) -> Void,
        isCurrent: @escaping @MainActor () -> Bool,
        onResult: @escaping @MainActor (NativeProposalOutcome) -> Void
    ) {
        _session = StateObject(wrappedValue: ProposalCreationSession(
            intent: .website(website, source: source), walletHandoff: walletHandoff, isCurrent: isCurrent
        ))
        imported = true
        self.onResult = onResult
    }

    init(
        payments: VaultPaymentRequest, isCurrent: @escaping @MainActor () -> Bool,
        onResult: @escaping @MainActor (NativeProposalOutcome) -> Void
    ) {
        _session = StateObject(wrappedValue: ProposalCreationSession(intent: .payments(payments), isCurrent: isCurrent))
        imported = false
        self.onResult = onResult
    }

    init(
        swap: SwapRequest, isCurrent: @escaping @MainActor () -> Bool,
        onResult: @escaping @MainActor (NativeProposalOutcome) -> Void
    ) {
        _session = StateObject(wrappedValue: ProposalCreationSession(intent: .swap(swap), isCurrent: isCurrent))
        imported = false
        self.onResult = onResult
    }

    init(
        jupiter: JupiterProposalRequest, isCurrent: @escaping @MainActor () -> Bool,
        onResult: @escaping @MainActor (NativeProposalOutcome) -> Void
    ) {
        _session = StateObject(wrappedValue: ProposalCreationSession(intent: .jupiter(jupiter), isCurrent: isCurrent))
        imported = false
        self.onResult = onResult
    }

    init(configuration: ConfigProposalRequest, onResult: @escaping @MainActor (NativeProposalOutcome) -> Void) {
        _session = StateObject(wrappedValue: ProposalCreationSession(intent: .configuration(configuration), isCurrent: { true }))
        imported = false
        self.onResult = onResult
    }

    private var title: String {
        switch session.intent {
        case .payments(let input): return input.lines.count == 1 ? "Review transfer" : "Review \(input.lines.count) payments"
        case .swap: return "Review swap"
        case .jupiter(let request): return request.plan.desk.target.opening ? "Review SOL hedge" : "Review full close"
        case .imported: return "Review proposal"
        case .website: return "Review site proposal"
        case .configuration: return "Review changes"
        }
    }

    private var back: String {
        switch session.intent {
        case .payments(let input): return input.lines.count == 1 ? "Back to transfer" : "Edit payments"
        case .swap: return "Back to swap"
        case .jupiter: return "Back to plan"
        case .imported, .website, .configuration: return "Close"
        }
    }

    public var body: some View {
        NavigationStack {
            Group {
                switch session.phase {
                case .idle, .preparing: progress("Verifying accounts and simulating…")
                case .ready:
                    if case .configuration(let review) = session.prepared {
                        ConfigurationReview(
                            review: review, walletName: session.walletName, acknowledged: $acknowledged, confirm: session.confirm
                        )
                    } else if let review = session.review {
                        ProposalReviewDetails(
                            review: review, swap: session.swapReview, jupiter: session.jupiterReview, website: session.website,
                            walletName: session.walletName, origin: session.intent.origin,
                            acknowledged: $acknowledged, confirm: session.confirm, close: close
                        )
                    }
                case .checking: progress("Rechecking the reviewed transaction…")
                case .wallet: progress("Waiting for \(session.walletName)…")
                case .unlocking: progress("Waiting for unlock…")
                case .sending: progress("Checking confirmation…")
                case .confirmed(let entry): result(entry, confirmed: true)
                case .pending(let entry): result(entry, confirmed: false)
                case .failed(let message): stopped("Review stopped", message)
                case .cancelled: stopped("Request cancelled", "The app did not submit a transaction.")
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(TreasuryStyle.paper)
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                if session.phase.outcome == nil {
                    ToolbarItem(placement: .cancellationAction) {
                        Button(session.phase == .sending ? "Close" : "Cancel") { close() }
                    }
                }
            }
            .interactiveDismissDisabled(session.phase.busy)
        }
        .tint(TreasuryStyle.accent)
        .task {
            session.foreground.update(handoffAllowed)
            await session.start()
        }
        .onChange(of: handoffAllowed) { allowed in
            session.foreground.update(allowed)
            if allowed && session.phase == .idle { Task { await session.start() } }
            if allowed && imported { deliver() }
        }
        .onChange(of: session.phase) { _ in
            if imported && handoffAllowed { deliver() }
        }
        .onDisappear {
            session.close()
            deliver()
        }
    }

    private func close() {
        session.close()
        dismiss()
        deliver()
    }

    private func deliver() {
        guard !delivered, let outcome = session.phase.outcome else { return }
        delivered = true
        onResult(outcome)
    }

    private func progress(_ message: String) -> some View {
        VStack(spacing: TreasuryStyle.inset) {
            ProgressView()
            Text(message).font(.headline).multilineTextAlignment(.center)
            if session.phase == .sending {
                Text("You can close this view and check the signature later in Send.")
                    .foregroundStyle(TreasuryStyle.muted)
                    .multilineTextAlignment(.center)
            }
        }
        .padding(TreasuryStyle.section)
        .accessibilityElement(children: .combine)
    }

    private func stopped(_ title: String, _ message: String) -> some View {
        ScrollView {
            VStack(spacing: TreasuryStyle.inset) {
                Image(systemName: "exclamationmark.circle").font(.largeTitle).foregroundStyle(TreasuryStyle.muted)
                Text(title).font(.headline)
                Text(message).foregroundStyle(TreasuryStyle.muted).multilineTextAlignment(.center)
                    .fixedSize(horizontal: false, vertical: true)
                if let history = session.proposalHistory {
                    Link("Check proposals on the web", destination: history)
                        .frame(minHeight: TreasuryStyle.target)
                        .kitTestId("proposal-history-web")
                }
                closeButton(back)
            }
            .padding(TreasuryStyle.section)
        }
    }

    private func result(_ entry: CreationReceipt, confirmed: Bool) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: TreasuryStyle.inset) {
                Image(systemName: confirmed ? "checkmark.circle.fill" : "clock")
                    .font(.largeTitle).foregroundStyle(TreasuryStyle.accent).accessibilityHidden(true)
                Text(confirmed ? "Proposal #\(entry.index) created" : "Confirmation pending")
                    .font(.title2.bold())
                Text(confirmed
                     ? "Members can now review the proposal. Execution is a separate step."
                     : "Check the signature before trying again. The app won’t open your wallet again.")
                    .foregroundStyle(TreasuryStyle.muted)
                if let signature = entry.signature {
                    ReviewKey("Proposal creation signature", signature)
                    Link("View transaction", destination: SignRules.explorerTransactionURL(signature))
                        .frame(minHeight: TreasuryStyle.target)
                }
                ReviewKey("Proposal address", entry.proposal)
                closeButton(!imported && confirmed ? "View proposal" : "Done")
            }
            .padding(TreasuryStyle.section)
        }
    }

    private func closeButton(_ title: String) -> some View {
        Button { close() } label: {
            Text(title).font(.headline).frame(maxWidth: .infinity, minHeight: TreasuryStyle.target)
        }
        .buttonStyle(.borderedProminent)
        .tint(TreasuryStyle.solid)
    }
}

private struct ProposalReviewDetails: View {
    let review: ReviewedVaultProposal
    let swap: ReviewedSwapProposal?
    let jupiter: ReviewedJupiterProposal?
    let website: WebsiteRequest?
    let walletName: String
    let origin: String?
    @Binding var acknowledged: Bool
    let confirm: () -> Void
    let close: () -> Void
    @Environment(\.proposalHandoffAllowed) private var handoffAllowed

    private var built: BuiltVaultProposal { review.built }
    private var name: String? {
        guard let transfer = review.transfer else { return nil }
        return (try? SendAddressBook.shared.contacts(in: transfer.request.balance.multisig))?
            .first(where: { $0.address == transfer.request.recipient })?.name
    }

    private var warnings: [String] {
        var rows: [String] = []
        if origin != nil { rows.append("Check the requesting site and every vault action.") }
        if let jupiter {
            rows.append(jupiter.checked.target.opening
                ? "A SOL short can be liquidated. The vault could lose its USDC collateral."
                : "The entire position at fill time will close. The final amount depends on the price and accrued fees.")
            rows.append("A keeper processes the request after execution. Check for a fill or a refund before proposing again.")
        }
        if let swap {
            rows.append("Check the tokens, minimum received and the selected vault. The expected price may change before execution.")
            if swap.request.quote.input.amount > swap.effects.remaining {
                rows.append("This swap uses more than half the vault’s balance of the asset you’re selling.")
            }
        }
        if let transfer = review.transfer {
            if name == nil { rows.append("This recipient isn’t saved in your address book.") }
            if !transfer.recipientExists { rows.append("The recipient has no SOL account yet.") }
            if !transfer.recipientOnCurve {
                rows.append("This address is off the signing curve. Verify which program controls it.")
            }
            if transfer.raw > transfer.remaining {
                rows.append("This transfer uses more than half the vault’s balance of this asset.")
            }
        } else if let site = review.websitePayments {
            rows.append(contentsOf: SitePaymentRows(summary: site.summary, review: site).warnings)
        } else if let payments = review.payments {
            rows.append("Check all \(payments.lines.count) recipients and amounts. Members approve the entire list together.")
            if payments.request.total > payments.request.remaining {
                rows.append("The payments use more than half the vault’s balance of this asset.")
            }
        }
        for flag in review.built.decoded.flags {
            rows.append(flag.code.rawValue.replacingOccurrences(of: "_", with: " ").capitalized)
        }
        return rows
    }

    var body: some View {
        List {
            if let origin {
                Section {
                    ReviewKey("Requested by", origin)
                    if let website {
                        Text("Your wallet signs one proposal. Members decide on approval and execution separately.")
                            .font(.subheadline).foregroundStyle(TreasuryStyle.muted)
                        WebsiteRequestDetails(request: website)
                    }
                }
            }
            if let swap {
                let quote = swap.request.quote
                Section {
                    VerifiedSwapReview(
                        swap: quote.swap, quote: quote, effects: swap.effects,
                        memberFee: review.feeLamports, purpose: .proposal
                    )
                    .listRowInsets(EdgeInsets())
                    ReviewKey("Vault \(built.request.vaultIndex)", built.vault)
                    ReviewKey("Sell · \(quote.input.sell.rawValue)", quote.input.sell.mint)
                    ReviewKey("Receive · \(quote.input.buy.rawValue)", quote.input.buy.mint)
                }
            } else if let jupiter {
                JupiterReviewDetails(review: jupiter)
            } else if let transfer = review.transfer {
                transferSummary(transfer)
            } else if let payments = review.payments {
                SendPaymentReview(payments: payments)
            } else if let site = review.websitePayments {
                Section {
                    SitePaymentRows(summary: site.summary, review: site)
                }
            } else {
                Section("Vault actions") {
                    ForEach(Array(built.decoded.actions.enumerated()), id: \.offset) { _, action in
                        let summary = SignRules.describeAction(action)
                        VStack(alignment: .leading, spacing: TreasuryStyle.gap) {
                            Text(summary.title).font(.headline)
                            ForEach(Array(summary.lines.enumerated()), id: \.offset) { _, line in
                                Text(line).font(.subheadline).foregroundStyle(TreasuryStyle.muted)
                            }
                            ExactActionReview(action: action)
                        }
                    }
                }
            }
            if swap == nil && jupiter == nil { effects }
            feeSection
            proofSection
            if !warnings.isEmpty {
                Section {
                    ForEach(Array(warnings.enumerated()), id: \.offset) { _, warning in
                        Label(warning, systemImage: "exclamationmark.triangle")
                            .font(.subheadline)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    Toggle("I checked these details", isOn: $acknowledged)
                        .frame(minHeight: TreasuryStyle.target)
                        .kitTestId("send-acknowledge")
                }
            }
            Section {
                VStack(alignment: .leading, spacing: TreasuryStyle.inset) {
                    Text("Create proposal #\(built.transactionIndex)")
                        .font(.headline)
                    Text("Requires \(review.threshold) \(review.threshold == 1 ? "approval" : "approvals"). This signature creates the proposal only.")
                        .font(.subheadline).foregroundStyle(TreasuryStyle.muted)
                    if review.timeLock != 0 {
                        Text("Execution delay after approval · \(review.timeLock) seconds")
                            .font(.subheadline).foregroundStyle(TreasuryStyle.muted)
                    }
                    if let swap {
                        TimelineView(.periodic(from: .now, by: 1)) { context in
                            if swap.request.quote.isFresh(at: context.date) {
                                hold
                            } else if website != nil {
                                Text("The site price check expired. Ask for a fresh request.").font(.subheadline)
                                Button("Close review", action: close).frame(minHeight: TreasuryStyle.target)
                            } else {
                                Text("Quote expired. Return to Swap for a new price.").font(.subheadline)
                                Button("Back to swap", action: close).frame(minHeight: TreasuryStyle.target)
                            }
                        }
                    } else if let jupiter {
                        TimelineView(.periodic(from: .now, by: 1)) { context in
                            let timestamp = Int64(context.date.timeIntervalSince1970 * 1_000)
                            if jupiter.request.plan.isCurrent(now: timestamp) {
                                hold
                            } else {
                                Text("Plan expired. Refresh prices to review a new limit.")
                                    .font(.subheadline)
                                Button("Back to plan", action: close).frame(minHeight: TreasuryStyle.target)
                            }
                        }
                    } else {
                        hold
                    }
                }
            }
            .listRowBackground(Color.clear)
        }
        .treasuryList()
    }

    private var hold: some View {
        HoldToConfirm(
            .propose, object: "proposal \(built.transactionIndex)", long: !warnings.isEmpty,
            done: "Checking transaction", testId: "send-hold", onConfirm: confirm
        )
        .disabled(!handoffAllowed || (!warnings.isEmpty && !acknowledged))
    }

    private func transferSummary(_ transfer: VerifiedVaultTransfer) -> some View {
        let asset = transfer.request.balance
        let unit = SendSelection.label(asset.mint)
        return Section {
            VStack(alignment: .leading, spacing: TreasuryStyle.gap) {
                Text("\(transfer.amountText) \(unit)")
                    .font(.title.bold().monospacedDigit())
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityAddTraits(.isHeader)
                if let name { Text(name).font(.headline) }
                ReviewKey("Recipient", transfer.request.recipient)
            }
            ReviewKey("From Vault \(asset.vaultIndex)", asset.vault)
            if let program = asset.tokenProgram {
                ReviewKey("Mint · \(asset.decimals) decimal places", asset.mint)
                ReviewKey(program == DecodePrograms.token ? "Token program" : "Token-2022 program", program)
                ReviewKey("Source token account", asset.source)
                ReviewKey(transfer.createsTokenAccount ? "New recipient token account" : "Recipient token account",
                          transfer.destination)
            }
            if let memo = transfer.request.memo { ReviewKey("Public memo", memo) }
        }
    }

    private var effects: some View {
        Section {
            if let site = review.websitePayments {
                ReviewKey("Vault \(built.request.vaultIndex) · Solana Mainnet", built.vault)
                ReviewKey("Squadron", built.request.multisig)
                if site.accountRentLamports > 0 {
                    amount("Total token account rent", SendAmount.sol(site.accountRentLamports))
                }
                amount("Vault SOL after payments and rent", SendAmount.sol(site.remainingLamports))
                ForEach(Array(site.totals.enumerated()), id: \.offset) { _, total in
                    let mint = total.transfer.asset.mint.value
                    if mint != "SOL",
                       let line = site.lines.first(where: { $0.request.balance.mint == mint }) {
                        let asset = line.request.balance
                        let remaining = VaultTransferAmount.format(asset.raw - total.raw, decimals: asset.decimals)
                        ReviewKey("Vault balance after payments", remaining + " " + total.unit)
                        ReviewKey("Mint", mint)
                    }
                }
            } else if let payments = review.payments {
                let asset = payments.request.balance
                let remaining = payments.request.remainingText
                let title = payments.lines.count == 1 ? "Vault balance after transfer" : "Vault balance after payments"
                amount(title, "\(remaining) \(SendSelection.label(asset.mint))")
                if payments.accountRentLamports > 0 {
                    amount("Token account rent", SendAmount.sol(payments.accountRentLamports))
                    amount("Vault SOL after rent", SendAmount.sol(asset.vaultLamports - payments.accountRentLamports))
                }
            } else {
                ReviewKey("Vault \(built.request.vaultIndex)", built.vault)
                ForEach(review.changes, id: \.address) { change in
                    VStack(alignment: .leading, spacing: TreasuryStyle.gap) {
                        ReviewKey("Writable account", change.address)
                        Text("\(change.before?.lamports ?? "0") → \(change.after?.lamports ?? "0") lamports")
                            .font(.footnote.monospacedDigit()).foregroundStyle(TreasuryStyle.muted)
                        if change.before?.dataB64 != change.after?.dataB64 {
                            Text("Account data changes").font(.caption)
                        }
                    }
                }
                if let memo = built.request.memo { ReviewKey("Public memo", memo) }
            }
        } header: {
            Text("Simulated execution")
        } footer: {
            Text("These changes happen only if the proposal is approved and executed. Balances can change before then.")
        }
    }

    private var feeSection: some View {
        Section {
            ReviewKey("Signing wallet · \(walletName)", built.request.creator)
            amount("Network fee", SendAmount.sol(review.feeLamports))
            amount("Vault transaction reserve", SendAmount.sol(review.transactionRentLamports))
            amount("Proposal reserve", SendAmount.sol(review.proposalRentLamports))
            amount("Total from your wallet", SendAmount.sol(review.walletCostLamports)).fontWeight(.semibold)
        } header: { Text("Proposal costs") }
    }

    private func amount(_ title: String, _ value: String) -> some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: TreasuryStyle.inset) {
                Text(title).fixedSize()
                Spacer()
                Text(value).monospacedDigit().fixedSize()
            }
            VStack(alignment: .leading, spacing: TreasuryStyle.gap) {
                Text(title)
                Text(value).monospacedDigit().fixedSize(horizontal: false, vertical: true)
            }
        }
        .font(.subheadline)
        .accessibilityElement(children: .combine)
    }

    private var proofSection: some View {
        Section {
            Label("Simulated on both providers", systemImage: "checkmark.shield.fill")
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(TreasuryStyle.accent)
            ReviewKey("Squadron", built.request.multisig)
            DisclosureGroup("Verification details") {
                ForEach(Array(review.blockhash.endpoints.enumerated()), id: \.offset) { number, value in
                    ReviewKey("Provider \(number + 1)", URL(string: value)?.host ?? "Verified provider")
                }
                ReviewKey("Verified slot", String(review.slot))
                ReviewKey("Last valid block height", String(review.blockhash.lastValidBlockHeight))
                ReviewKey("Transaction account", built.transactionAddress)
                ReviewKey("Proposal account", built.proposalAddress)
                if let bytes = try? ByteCodec.hexDecode(review.transaction.messageHex) {
                    ReviewKey("Wallet message SHA-256", ByteCodec.sha256Hex(bytes))
                }
                ForEach(Array(built.request.instructions.enumerated()), id: \.offset) { i, ix in
                    ReviewKey("Program \(i + 1)", ix.programId)
                    ForEach(Array(ix.accounts.enumerated()), id: \.offset) { _, key in
                        ReviewKey((key.isWritable ? "Writable" : "Read only") + (key.isSigner ? " · signer" : ""), key.pubkey)
                    }
                    ReviewKey("Instruction bytes", ix.dataHex)
                }
            }
            .frame(minHeight: TreasuryStyle.target)
        }
    }
}
