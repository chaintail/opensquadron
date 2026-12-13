import ChainCore
import SwiftUI
import UIKit

/// S10 Proposal Detail: unfolded flight strip with device-decoded actions, simulation verdict,
/// risk flags, balance changes, registered detail panels in fixed order, approvals, two-endpoint
/// verification receipt, and a sticky bottom dock that opens the S11 sign sheet.
public struct ProposalDetailScreen: View {
    public enum InstructionMode: String, Hashable, Sendable {
        case decoded
        case raw
    }

    @ObservedObject private var store: ProposalsStore
    private let proposalIndex: String
    private let proposalMultisig: String?
    private let nav: ShellNavigator?
    private let onConnect: (() -> Void)?
    private let onRepropose: ((ProposalView) -> Void)?
    private let onOpenURL: ((URL) -> Void)?

    @Environment(\.openURL) private var openURL
    @State private var instructionMode: InstructionMode
    @State private var dockAcknowledged = false
    @State private var activeSignRequest: ActiveSignRequest?
    @State private var copiedLink = false

    public init(
        store: ProposalsStore,
        proposalIndex: String,
        proposalMultisig: String? = nil,
        initialInstructionMode: InstructionMode = .decoded,
        nav: ShellNavigator? = nil,
        onConnect: (() -> Void)? = nil,
        onRepropose: ((ProposalView) -> Void)? = nil,
        onOpenURL: ((URL) -> Void)? = nil
    ) {
        self.store = store
        self.proposalIndex = proposalIndex
        self.proposalMultisig = proposalMultisig ?? store.selectedMultisig
        self.nav = nav
        self.onConnect = onConnect
        self.onRepropose = onRepropose
        self.onOpenURL = onOpenURL
        _instructionMode = State(initialValue: initialInstructionMode)
    }

    public var body: some View {
        let matches = proposalMultisig != nil && proposalMultisig == store.selectedMultisig
        let proposal = proposalMultisig.flatMap { store.proposal(multisig: $0, index: proposalIndex) }
        let snapshot = store.snapshot
        let nowMs = store.currentNowMs

        Group {
            if !matches {
                errorState(message: "Select the squadron in this proposal link to view it.", switchSquadron: true)
            } else if let proposal, let snapshot {
                detailContent(proposal: proposal, snapshot: snapshot, nowMs: nowMs)
            } else if case .error(let message) = store.loadState {
                errorState(message: message)
            } else if store.loadState == .loaded {
                errorState(message: "This proposal was not found on both endpoints.")
            } else {
                loadingSkeleton
            }
        }
        .navigationTitle("#\(proposalIndex)")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar(.hidden, for: .tabBar)
        .task(id: store.scopeID) {
            guard matches else { return }
            await store.openProposals(index: proposalIndex)
        }
        .onChange(of: store.scopeID) { _ in
            activeSignRequest = nil
            dockAcknowledged = false
        }
        .onChange(of: proposal) { _ in dockAcknowledged = false }
        .toolbar {
            ToolbarItemGroup(placement: .navigationBarTrailing) {
                if let proposal, let snapshot {
                    let needs = ProposalModel.needsYou(proposal, snapshot: snapshot, viewer: store.viewer, nowMs: nowMs)
                    Formation(ProposalModel.formationInput(proposal, snapshot: snapshot, needs: needs))
                    Menu {
                        Button {
                            let url = SignRules.webProposalURL(
                                multisig: proposal.multisig.value,
                                index: proposal.index.value
                            )
                            UIPasteboard.general.string = url.absoluteString
                            copiedLink = true
                            DispatchQueue.main.asyncAfter(deadline: .now() + KitMotion.seconds(KitMotion.highlightDurationMs)) {
                                copiedLink = false
                            }
                        } label: {
                            Label(copiedLink ? ProposalWords.linkCopied : ProposalWords.copyLink, systemImage: "link")
                        }
                        .kitTestId("s10-copy-link")
                    } label: {
                        Image(systemName: "ellipsis.circle")
                            .frame(minWidth: 44, minHeight: 44)
                    }
                    .accessibilityLabel("More")
                }
            }
        }
        .kitSheet(item: $activeSignRequest) { request in
            SignSheetHost(
                store: store,
                request: request,
                onClose: {
                    activeSignRequest = nil
                    #if DEBUG
                    store.debugPresentedSignRequest = nil
                    #endif
                },
                onConnect: onConnect,
                onOpenURL: onOpenURL
            )
        }
        #if DEBUG
        .onAppear {
            if let pending = store.debugPresentedSignRequest, pending.proposal.index.value == proposalIndex {
                activeSignRequest = pending
            }
        }
        .onReceive(store.$debugPresentedSignRequest) { next in
            if let next {
                if next.proposal.index.value == proposalIndex {
                    activeSignRequest = next
                }
            } else {
                activeSignRequest = nil
            }
        }
        #endif
        .kitTestId("s10")
    }

    // MARK: - Loaded Detail

    private func detailContent(
        proposal: ProposalView,
        snapshot: SquadronSnapshot,
        nowMs: Int64
    ) -> some View {
        let needs = ProposalModel.needsYou(proposal, snapshot: snapshot, viewer: store.viewer, nowMs: nowMs)
        let venueCtx = store.venueContext(for: proposal)
        let markPrice = venueCtx.markPrice?.value.value
        let changes = ProposalModel.changeRows(proposal, snapshot: snapshot, mark: markPrice)
        let registeredPanels = ShellPanels.panels(for: DetailPanelInput.self)
        let hasRegisteredVenuePanel = registeredPanels.contains { $0.id == DetailPanelId.venue.rawValue }
        let builtInVenue = hasRegisteredVenuePanel ? nil : ProposalModel.venueSummary(for: proposal, context: venueCtx)
        let dock = ProposalModel.dockState(proposal, snapshot: snapshot, viewer: store.viewer, nowMs: nowMs)

        return List {
            SubmissionStatusSection(store: store, index: proposalIndex)
            if !proposal.read.match {
                mismatchSection(proposal: proposal)
            }
            headSection(proposal: proposal, snapshot: snapshot, nowMs: nowMs, needs: needs, mark: markPrice)
            verdictSection(proposal: proposal)

            if !proposal.flags.isEmpty {
                flagsSection(proposal: proposal)
            }

            if !changes.isEmpty {
                changesSection(rows: changes)
            }

            if let nav, !registeredPanels.contains(where: { $0.id == DetailPanelId.intel.rawValue }) {
                ProposalAdvisorySection(proposal: proposal, snapshot: snapshot, nav: nav,
                                        showWhy: !registeredPanels.contains { $0.id == DetailPanelId.why.rawValue })
            }

            if let builtInVenue {
                venueSection(summary: builtInVenue, nowMs: nowMs)
            }

            ForEach(registeredPanels) { panel in
                panel.content(DetailPanelInput(proposal: proposal))
            }

            instructionsSection(proposal: proposal)
            approvalsSection(proposal: proposal, snapshot: snapshot, needs: needs)
            readFromSection(proposal: proposal)
        }
        .treasuryList()
        .refreshable { await store.openProposals(index: proposalIndex) }
        .safeAreaInset(edge: .bottom) {
            if dock != .none && !store.submissions.contains(where: { $0.record.index == proposalIndex && !$0.state.isSettled }) {
                dockBar(dock: dock, proposal: proposal)
            }
        }
    }

    // MARK: - Sections

    private func mismatchSection(proposal: ProposalView) -> some View {
        Section {
            VStack(alignment: .leading, spacing: 8) {
                HStack(alignment: .top, spacing: 10) {
                    Image(systemName: "xmark.octagon.fill")
                        .font(.title3)
                        .foregroundStyle(.red)
                        .accessibilityHidden(true)
                    VStack(alignment: .leading, spacing: 4) {
                        Text(ProposalWords.mismatchTitle)
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(.red)
                        Text(ProposalWords.mismatchLine)
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                if !proposal.read.endpoints.isEmpty {
                    VStack(alignment: .leading, spacing: 2) {
                        ForEach(Array(proposal.read.endpoints.enumerated()), id: \.offset) { _, endpoint in
                            Text(ProposalModel.host(of: endpoint))
                                .kitText(OSType.monoSmall, numeric: true)
                                .foregroundStyle(.secondary)
                        }
                    }
                }
            }
            .padding(.vertical, 2)
            .kitTestId("s10-mismatch-banner")
        }
    }

    private func headSection(
        proposal: ProposalView,
        snapshot: SquadronSnapshot,
        nowMs: Int64,
        needs: Bool,
        mark: String?
    ) -> some View {
        let creator = ProposalModel.member(in: snapshot, key: proposal.creator.value)
        let proposeOnly = ProposalModel.proposeOnly(creator)
        let isYou = store.viewer.key == proposal.creator.value
        let proposerName = isYou ? ProposalWords.you : (creator?.label ?? KitTime.shortKey(proposal.creator.value))
        let status = ProposalModel.statusView(proposal, needs: needs)
        let amount = ProposalModel.amountLine(proposal, mark: mark)
        let permissions: [String] = {
            guard let creator else { return [] }
            var out: [String] = []
            if creator.initiate { out.append(proposeOnly ? "Propose only" : ProposalWords.permPropose) }
            if creator.vote { out.append(ProposalWords.permVote) }
            if creator.execute { out.append(ProposalWords.permExecute) }
            return out
        }()

        return Section {
            VStack(alignment: .leading, spacing: 12) {
                HStack(spacing: 8) {
                    ToneTag("#\(proposal.index.value)", tone: .ink, showGlyph: false)
                    Text(ProposalModel.kindWord(proposal).rawValue)
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                    if let vaultIdx = proposal.vaultIndex {
                        Text(ProposalWords.vault(Int(vaultIdx)))
                            .font(.footnote.weight(.semibold))
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    }
                    Spacer(minLength: 4)
                    Text(KitTime.clock(at: proposal.statusAt, now: nowMs))
                        .kitText(OSType.monoSmall, numeric: true)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }

                Text(KitNumber.keepUnits(ProposalModel.title(proposal)))
                    .kitText(OSType.detailTitle, numeric: true)
                    .foregroundStyle(.primary)
                    .lineLimit(3)
                    .fixedSize(horizontal: false, vertical: true)
                    .kitTestId("s10-title")

                if let amount {
                    Text(KitNumber.keepUnits(VaultPaymentSummary(proposal.actions)?.grouped == true ? "Total · " + amount : amount))
                        .kitText(OSType.body, numeric: true)
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                        .kitTestId("s10-amount")
                }
                PaymentNotes(actions: proposal.actions, proof: nil)

                VStack(alignment: .leading, spacing: 6) {
                    HStack(spacing: 6) {
                        Image(systemName: "key")
                            .font(.subheadline)
                            .foregroundStyle(isYou ? Color.accentColor : Color.secondary)
                            .accessibilityHidden(true)
                        (Text("\(ProposalWords.proposedBy) ")
                            .font(.footnote)
                            .foregroundColor(.secondary)
                            + Text(proposerName)
                            .font(.footnote.weight(.semibold))
                            .foregroundColor(.primary))
                    }
                    .kitTestId("s10-proposer")

                    if !permissions.isEmpty {
                        KitFlow(spacing: 6, rowSpacing: 6) {
                            ForEach(permissions, id: \.self) { perm in
                                ToneTag(perm, tone: .ink, showGlyph: false)
                            }
                        }
                    }
                }

                if status != nil || (proposal.status == .approved && !proposal.stale) {
                    KitFlow(spacing: 8, rowSpacing: 8) {
                        if let status {
                            ToneTag(status.word, tone: status.tone, showGlyph: false, testId: "s10-status")
                        }
                        if proposal.status == .approved && !proposal.stale {
                            CountdownChip(
                                executableAt: proposal.executableAt ?? 0,
                                now: store.nowOverrideMs,
                                testId: "s10-countdown"
                            )
                        }
                    }
                }
            }
            .padding(.vertical, 4)
        }
    }

    private func verdictSection(proposal: ProposalView) -> some View {
        let sim = ProposalModel.simView(proposal)
        let symbol: String
        let color: Color
        switch sim.verdict {
        case .pass:
            symbol = "checkmark.circle.fill"
            color = .green
        case .review:
            symbol = "exclamationmark.triangle.fill"
            color = .orange
        case .stop:
            symbol = "xmark.octagon.fill"
            color = .red
        }

        return Section {
            VStack(alignment: .leading, spacing: 10) {
                HStack(alignment: .top, spacing: 10) {
                    Image(systemName: symbol)
                        .font(.title3)
                        .foregroundStyle(color)
                        .accessibilityHidden(true)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(sim.title)
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(.primary)
                        Text(sim.lines.joined(separator: " "))
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
                KitFlow(spacing: 8, rowSpacing: 6) {
                    ForEach(sim.tags, id: \.self) { tag in
                        KitTag(tag)
                    }
                }
            }
            .padding(.vertical, 2)
            .kitTestId("s10-sim-tag")
        }
    }

    private func flagStyle(for severity: Severity) -> (symbol: String, color: Color) {
        switch severity {
        case .danger: return ("xmark.octagon.fill", .red)
        case .warn: return ("exclamationmark.triangle.fill", .orange)
        case .info: return ("info.circle.fill", .secondary)
        }
    }

    private func flagsSection(proposal: ProposalView) -> some View {
        Section {
            ForEach(Array(proposal.flags.enumerated()), id: \.offset) { _, flag in
                let style = flagStyle(for: flag.severity)

                VStack(alignment: .leading, spacing: 6) {
                    HStack(alignment: .center, spacing: 8) {
                        Image(systemName: style.symbol)
                            .foregroundStyle(style.color)
                            .accessibilityHidden(true)
                        Text(SignRules.flagTitle(for: flag.code))
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(.primary)
                        Spacer(minLength: 4)
                        KitTag(flag.enforcement == .onChain ? .onChain : .policy)
                    }

                    ForEach(flag.evidence.keys.sorted(), id: \.self) { key in
                        if let val = flag.evidence[key] {
                            LabeledContent(SignRules.evidenceLabel(key)) {
                                Text(SignRules.looksLikeAddress(val) ? KitTime.shortKey(val) : val)
                                    .kitText(SignRules.looksLikeAddress(val) ? OSType.monoSmall : OSType.caption, numeric: true)
                                    .foregroundStyle(.secondary)
                            }
                            .font(.footnote)
                        }
                    }
                }
                .padding(.vertical, 2)
                .kitTestId("s10-flag-\(flag.code.rawValue)")
            }
        }
        .kitTestId("s10-flags")
    }

    private func changesSection(rows: [ProposalChangeRow]) -> some View {
        Section(ProposalWords.secChanges) {
            ForEach(rows) { row in
                VStack(alignment: .leading, spacing: 6) {
                    HStack(alignment: .firstTextBaseline, spacing: 8) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(row.account)
                                .font(.footnote)
                                .foregroundStyle(.secondary)
                            Text(KitNumber.keepUnits(row.asset))
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(.primary)
                        }
                        Spacer(minLength: 8)
                        Text(row.change)
                            .font(.subheadline.weight(.semibold).monospacedDigit())
                            .foregroundStyle(row.isPositive ? Color.green : Color.red)
                            .lineLimit(1)
                    }

                    if let before = row.before, let after = row.after {
                        HStack(spacing: 6) {
                            Text(before)
                                .kitText(OSType.monoSmall, numeric: true)
                                .foregroundStyle(.secondary)
                            KitGlyphView(.right, size: 12)
                                .foregroundStyle(.secondary)
                            Text(after)
                                .kitText(OSType.monoSmall, numeric: true)
                                .fontWeight(.semibold)
                                .foregroundStyle(.primary)
                        }
                    }

                    if let gaugeBefore = row.gaugeBefore, let gaugeAfter = row.gaugeAfter {
                        KitGauge(
                            value: gaugeAfter,
                            before: gaugeBefore,
                            tone: row.isPositive ? .pass : .ink,
                            label: "\(row.before ?? "") to \(row.after ?? "")"
                        )
                    }
                }
                .padding(.vertical, 2)
            }
        }
        .kitTestId("s10-changes")
    }

    private func venueSection(summary: ProposalVenueSummary, nowMs: Int64) -> some View {
        Section {
            ForEach(summary.rows) { row in
                LabeledContent(row.label) {
                    HStack(spacing: 6) {
                        if let source = row.source, let observedAt = row.observedAtMs {
                            SourceChip(
                                source,
                                observedAt: observedAt,
                                now: nowMs,
                                freshMs: ProposalModel.priceFreshMs,
                                stale: row.stale,
                                testId: row.id == "fill" ? "s10-fill-source" : nil
                            )
                        }
                        Text(KitNumber.keepUnits(row.value))
                            .font(.body.monospacedDigit())
                            .foregroundStyle(.primary)
                            .lineLimit(1)
                    }
                }
            }

            if let asset = summary.exposureAsset,
               let beforePct = summary.exposureBeforePct,
               let beforeText = summary.exposureBeforeText,
               let afterPct = summary.exposureAfterPct,
               let afterText = summary.exposureAfterText
            {
                VStack(alignment: .leading, spacing: 8) {
                    Text(ProposalWords.netExposure(asset))
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(.secondary)
                    VStack(alignment: .leading, spacing: 4) {
                        LabeledContent(ProposalWords.nowLabel) {
                            Text(beforeText)
                                .font(.footnote.monospacedDigit())
                                .foregroundStyle(.primary)
                        }
                        KitGauge(value: beforePct, tone: .ink, label: "\(ProposalWords.nowLabel) \(beforeText)")
                    }
                    .kitTestId("s10-exposure-before")

                    VStack(alignment: .leading, spacing: 4) {
                        LabeledContent(ProposalWords.afterLabel) {
                            Text(afterText)
                                .font(.footnote.monospacedDigit())
                                .foregroundStyle(.primary)
                        }
                        KitGauge(value: afterPct, before: beforePct, tone: .pass, label: "\(ProposalWords.afterLabel) \(afterText)")
                    }
                    .kitTestId("s10-exposure-after")
                }
                .padding(.vertical, 4)
            }
        } header: {
            HStack(spacing: 8) {
                Text(ProposalWords.secVenue)
                Spacer(minLength: 4)
                if summary.isExperimental {
                    KitTag(.experimental)
                }
                Text(summary.venueName)
                    .font(.footnote)
                    .foregroundStyle(.secondary)
            }
        }
        .kitTestId("s10-panel-venue")
    }

    private func instructionsSection(proposal: ProposalView) -> some View {
        let parsedRaw = ProposalModel.rawInstructions(innerMessageB64: proposal.innerMessageB64)
        let toggleOptions = [
            KitSegmentOption(InstructionMode.decoded, label: ProposalWords.decoded),
            KitSegmentOption(InstructionMode.raw, label: ProposalWords.raw),
        ]

        return Section(ProposalWords.secInstructions) {
            KitSegmented(toggleOptions, selection: $instructionMode)
                .listRowInsets(EdgeInsets(top: 6, leading: 16, bottom: 6, trailing: 16))
                .kitTestId("s10-raw-toggle")

            if instructionMode == .raw, let parsedRaw {
                ForEach(parsedRaw) { ix in
                    rawInstructionRow(number: ix.id + 1, ix: ix)
                }
                .kitTestId("s10-raw")
            } else {
                ForEach(Array(proposal.actions.enumerated()), id: \.offset) { idx, action in
                    let desc = SignRules.describeAction(action)
                    let isUnknown = action.kind == "unknown"
                    VStack(alignment: .leading, spacing: 6) {
                        HStack(alignment: .firstTextBaseline, spacing: 8) {
                            Text("\(idx + 1)")
                                .kitText(OSType.monoSmall, numeric: true)
                                .foregroundStyle(.secondary)
                            if isUnknown {
                                Image(systemName: "exclamationmark.triangle.fill")
                                    .font(.footnote)
                                    .foregroundStyle(.orange)
                                    .accessibilityHidden(true)
                            }
                            Text(KitNumber.keepUnits(PaymentNotes.actionTitle(action, fallback: desc.title)))
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(isUnknown ? Color.orange : Color.primary)
                                .fixedSize(horizontal: false, vertical: true)
                        }

                        if case .transfer = action {
                            ExactActionReview(action: action)
                        } else if PaymentNotes.isSetup(action, actions: proposal.actions) {
                            Text("Verify the destination token account when signing.")
                                .font(.footnote).foregroundStyle(TreasuryStyle.muted)
                        } else if case .config(let change) = action, change.op == .setRentCollector {
                            RentCollectionReview(change: change)
                        } else if instructionMode == .raw {
                            if case .unknown(let unknown) = action {
                                rawUnknownDetails(unknown)
                            } else {
                                decodedActionLines(desc.lines)
                            }
                        } else {
                            decodedActionLines(desc.lines)
                        }
                    }
                    .padding(.vertical, 2)
                }
                .kitTestId(instructionMode == .raw ? "s10-raw" : "s10-actions")
            }
        }
    }

    private func decodedActionLines(_ lines: [String]) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            ForEach(Array(lines.enumerated()), id: \.offset) { _, line in
                if !line.trimmingCharacters(in: .whitespaces).isEmpty {
                    formattedActionLine(line)
                }
            }
        }
    }

    @ViewBuilder
    private func formattedActionLine(_ line: String) -> some View {
        let parts = line.split(separator: " ", omittingEmptySubsequences: true).map(String.init)
        if let last = parts.last, SignRules.looksLikeAddress(last), parts.count >= 2 {
            let prefix = parts.dropLast().joined(separator: " ")
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Text(prefix)
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                Text(KitTime.shortKey(last))
                    .kitText(OSType.monoSmall, numeric: true)
                    .foregroundStyle(.primary)
            }
            .accessibilityElement(children: .combine)
            .accessibilityLabel("\(prefix) \(last)")
        } else if parts.count == 2, parts[0] == "Data" {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Text("Data")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                Text(parts[1])
                    .kitText(OSType.monoSmall, numeric: true)
                    .foregroundStyle(.secondary)
                    .lineLimit(2)
            }
        } else {
            Text(KitNumber.keepUnits(line))
                .font(.footnote)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    private func rawInstructionRow(number: Int, ix: ProposalRawInstruction) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 8) {
                Text("\(number)")
                    .kitText(OSType.monoSmall, numeric: true)
                    .foregroundStyle(.secondary)
                switch ix.programId {
                case .pubkey(let key, _, _):
                    Text(KitTime.shortKey(key))
                        .kitText(OSType.label, numeric: true)
                case .lookup(let table, let entry, _):
                    Text(ProposalWords.tableEntry(KitTime.shortKey(table), entry: entry))
                        .kitText(OSType.label, numeric: true)
                }
            }

            VStack(alignment: .leading, spacing: 4) {
                Text(ProposalWords.program)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.secondary)
                rawKeyView(ix.programId, full: true)
            }

            VStack(alignment: .leading, spacing: 4) {
                Text(ProposalWords.accounts)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.secondary)
                ForEach(Array(ix.keys.enumerated()), id: \.offset) { idx, key in
                    HStack(spacing: 6) {
                        Text("\(idx)")
                            .kitText(OSType.monoSmall, numeric: true)
                            .foregroundStyle(.secondary)
                        rawKeyView(key, full: false)
                        if key.isSigner {
                            ToneTag(ProposalWords.signer, tone: .you, showGlyph: false)
                        }
                        if key.isWritable {
                            ToneTag(ProposalWords.writable, tone: .review, showGlyph: false)
                        }
                    }
                }
            }

            VStack(alignment: .leading, spacing: 4) {
                Text(ProposalWords.data)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.secondary)
                Text(ix.dataHex)
                    .kitText(OSType.raw)
                    .foregroundStyle(.primary)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(8)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(Color(.tertiarySystemFill), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
            }
        }
        .padding(.vertical, 4)
    }

    @ViewBuilder
    private func rawKeyView(_ key: ProposalRawKey, full: Bool) -> some View {
        switch key {
        case .pubkey(let value, _, _):
            KeyText(value, full: full)
        case .lookup(let table, let entry, _):
            Text(ProposalWords.tableEntry(KitTime.shortKey(table), entry: entry))
                .kitText(OSType.monoSmall, numeric: true)
                .foregroundStyle(.secondary)
        }
    }

    private func rawUnknownDetails(_ unknown: DecodedActionUnknown) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(ProposalWords.program)
                .font(.caption.weight(.semibold))
                .foregroundStyle(.secondary)
            KeyText(unknown.programId.value, full: true)

            Text(ProposalWords.accounts)
                .font(.caption.weight(.semibold))
                .foregroundStyle(.secondary)
            ForEach(Array(unknown.accounts.enumerated()), id: \.offset) { idx, key in
                HStack(spacing: 6) {
                    Text("\(idx)")
                        .kitText(OSType.monoSmall, numeric: true)
                        .foregroundStyle(.secondary)
                    KeyText(key.pubkey.value)
                    if key.isSigner {
                        ToneTag(ProposalWords.signer, tone: .you, showGlyph: false)
                    }
                    if key.isWritable {
                        ToneTag(ProposalWords.writable, tone: .review, showGlyph: false)
                    }
                }
            }

            Text(ProposalWords.data)
                .font(.caption.weight(.semibold))
                .foregroundStyle(.secondary)
            Text(unknown.dataHex)
                .kitText(OSType.raw)
                .foregroundStyle(.primary)
                .textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
                .padding(8)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Color(.tertiarySystemFill), in: RoundedRectangle(cornerRadius: 8, style: .continuous))
        }
        .padding(.top, 4)
    }

    private func approvalsSection(
        proposal: ProposalView,
        snapshot: SquadronSnapshot,
        needs: Bool
    ) -> some View {
        let rows = ProposalModel.approvalRows(proposal, snapshot: snapshot, viewer: store.viewer)
        let lockLine = ProposalModel.timeLockLine(snapshot: snapshot)

        return Section {
            ForEach(rows) { row in
                HStack(spacing: 10) {
                    approvalIcon(for: row.state)
                    VStack(alignment: .leading, spacing: 2) {
                        Text(row.isYou ? "\(row.label), \(ProposalWords.you)" : row.label)
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(.primary)
                            .lineLimit(1)
                        Text(KitTime.shortKey(row.key))
                            .kitText(OSType.monoSmall, numeric: true)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    }
                    Spacer(minLength: 8)
                    Text(row.state.word)
                        .kitText(OSType.monoSmall, numeric: true)
                        .foregroundStyle(approvalColor(for: row.state))
                        .lineLimit(1)
                }
                .padding(.vertical, 2)
            }
        } header: {
            HStack {
                Text(ProposalWords.secApprovals)
                Spacer(minLength: 4)
                Formation(ProposalModel.formationInput(proposal, snapshot: snapshot, needs: needs))
            }
        } footer: {
            if let lockLine {
                Text(lockLine)
            }
        }
        .kitTestId("s10-approvals")
    }

    private func approvalIcon(for state: ProposalVoteState) -> some View {
        let symbol: String
        switch state {
        case .approved: symbol = "checkmark.circle.fill"
        case .rejected: symbol = "xmark.circle.fill"
        case .you: symbol = "circle.inset.filled"
        case .notYet: symbol = "circle"
        }
        return Image(systemName: symbol)
            .foregroundStyle(approvalColor(for: state))
            .accessibilityHidden(true)
    }

    private func approvalColor(for state: ProposalVoteState) -> Color {
        switch state {
        case .approved: return .green
        case .rejected: return .red
        case .you: return .accentColor
        case .notYet: return .secondary
        }
    }

    private func readFromSection(proposal: ProposalView) -> some View {
        let maxSlot = proposal.read.accounts.map(\.slot).max() ?? 0
        let slotText = maxSlot > 0 ? ProposalWords.slot(ProposalModel.formatSlot(maxSlot)) : nil

        return Section(ProposalWords.secReadFrom) {
            ForEach(Array(proposal.read.endpoints.enumerated()), id: \.offset) { _, endpoint in
                LabeledContent {
                    if let slotText {
                        Text(slotText)
                            .kitText(OSType.monoSmall, numeric: true)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    }
                } label: {
                    Text(ProposalModel.host(of: endpoint))
                        .kitText(OSType.monoSmall, numeric: true)
                        .foregroundStyle(.primary)
                        .lineLimit(1)
                }
            }

            HStack(spacing: 8) {
                Image(systemName: proposal.read.match ? "checkmark.circle.fill" : "xmark.octagon.fill")
                    .foregroundStyle(proposal.read.match ? Color.green : Color.red)
                    .accessibilityHidden(true)
                Text(proposal.read.match ? ProposalWords.accountsMatch : ProposalWords.accountsDiffer)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(proposal.read.match ? Color.green : Color.red)
            }

            Button(ProposalWords.proposalOnExplorer) {
                let url = ProposalModel.explorerAddressURL(proposal.pdas.proposal.value)
                if let onOpenURL { onOpenURL(url) } else { openURL(url) }
            }
            .frame(minHeight: 44, alignment: .leading)
            .kitTestId("s10-explorer-proposal")

            Button(ProposalWords.transactionOnExplorer) {
                let url = ProposalModel.explorerAddressURL(proposal.pdas.transaction.value)
                if let onOpenURL { onOpenURL(url) } else { openURL(url) }
            }
            .frame(minHeight: 44, alignment: .leading)
        }
        .kitTestId("s10-endpoints")
    }

    // MARK: - Sticky Bottom Dock

    private func dockBar(dock: ProposalDockState, proposal: ProposalView) -> some View {
        let showKeyLine: Bool = {
            switch dock {
            case .vote, .ready, .repropose: return true
            case .unknownBlocked(let canReject, let canCancel): return canReject || canCancel
            case .locked(_, let canCancel): return canCancel
            default: return false
            }
        }()

        return VStack(spacing: 10) {
            Divider()
            VStack(spacing: 10) {
                dockBody(dock: dock, proposal: proposal)
                if showKeyLine, let walletName = store.viewer.walletName, let key = store.viewer.key {
                    ViewThatFits(in: .horizontal) {
                        Text(ProposalWords.signsWith(wallet: walletName, key: KitTime.shortKey(key)))
                            .kitText(OSType.monoSmall, numeric: true)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                        VStack(spacing: 2) {
                            Text("Signs with \(walletName)")
                                .kitText(OSType.monoSmall)
                                .foregroundStyle(.secondary)
                            Text("key \(KitTime.shortKey(key))")
                                .kitText(OSType.monoSmall, numeric: true)
                                .foregroundStyle(.secondary)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .center)
                }
            }
            .padding(.horizontal, 16)
            .padding(.bottom, 10)
        }
        .background(.bar)
        .kitTestId("s10-dock")
    }

    @ViewBuilder
    private func dockBody(dock: ProposalDockState, proposal: ProposalView) -> some View {
        switch dock {
        case .none:
            EmptyView()

        case .vote(let flagged, let approveExecute):
            if approveExecute {
                Text("This approval meets the threshold. Execution needs a separate review.")
                    .font(.footnote)
                    .foregroundStyle(TreasuryStyle.muted)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if flagged {
                Toggle(isOn: $dockAcknowledged) {
                    Text(ProposalWords.ack)
                        .font(.subheadline)
                        .foregroundStyle(.primary)
                }
                .tint(.red)
                .frame(minHeight: 44)
                .kitTestId("s10-ack")
            }
            HStack(spacing: 10) {
                KitButton(ProposalWords.reject, tone: .secondary, wide: true, testId: "s10-reject") {
                    activeSignRequest = ActiveSignRequest(proposal: proposal, action: .reject)
                }
                if flagged {
                    KitButton(ProposalWords.approveAnyway, tone: .danger, wide: true, testId: "s10-approve") {
                        activeSignRequest = ActiveSignRequest(proposal: proposal, action: .approve)
                    }
                    .disabled(!dockAcknowledged)
                } else {
                    KitButton(ProposalWords.approve, tone: .primary, wide: true, testId: "s10-approve") {
                        activeSignRequest = ActiveSignRequest(proposal: proposal, action: .approve)
                    }
                }
            }

        case .unknownBlocked(let canReject, let canCancel):
            VStack(alignment: .leading, spacing: 10) {
                NothingToSign(.unknownInstruction, testId: "s10-nothing")
                Text(ProposalWords.unknownBlockedLine)
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                if canReject {
                    KitButton(ProposalWords.reject, tone: .secondary, wide: true, testId: "s10-reject") {
                        activeSignRequest = ActiveSignRequest(proposal: proposal, action: .reject)
                    }
                } else if canCancel {
                    KitButton(ProposalWords.cancel, tone: .secondary, wide: true, testId: "s10-cancel") {
                        activeSignRequest = ActiveSignRequest(proposal: proposal, action: .cancel)
                    }
                }
            }

        case .mismatch:
            NothingToSign(.endpoints, testId: "s10-nothing")

        case .execFailed(let reason):
            VStack(spacing: 6) {
                NothingToSign(.executeCheck, testId: "s10-nothing")
                if let reason, !reason.isEmpty {
                    Text(reason)
                        .kitText(OSType.monoSmall, numeric: true)
                        .foregroundStyle(.secondary)
                        .lineLimit(2)
                }
            }

        case .waiting(let more):
            HStack(spacing: 8) {
                Image(systemName: "clock")
                    .foregroundStyle(.secondary)
                    .accessibilityHidden(true)
                Text(ProposalWords.youApproved(more: more))
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(.primary)
            }
            .frame(maxWidth: .infinity, minHeight: 44)
            .kitTestId("s10-waiting")

        case .locked(let executableAtMs, let canCancel):
            HStack(spacing: 10) {
                if canCancel {
                    KitButton(ProposalWords.cancel, tone: .secondary, testId: "s10-cancel") {
                        activeSignRequest = ActiveSignRequest(proposal: proposal, action: .cancel)
                    }
                }
                HStack {
                    CountdownChip(executableAt: executableAtMs, now: store.nowOverrideMs)
                }
                .frame(maxWidth: .infinity, minHeight: 44)
            }

        case .ready(let canExecute, let canCancel):
            if canExecute {
                Text("Review the exact transaction and simulate it before signing.")
                    .font(.footnote)
                    .foregroundStyle(TreasuryStyle.muted)
                    .fixedSize(horizontal: false, vertical: true)
            } else if proposal.kind != .vault {
                Text("Execution of this proposal type is unavailable on this device.")
                    .font(.footnote)
                    .foregroundStyle(TreasuryStyle.muted)
            }
            HStack(spacing: 10) {
                if canCancel {
                    KitButton(ProposalWords.cancel, tone: .secondary, testId: "s10-cancel") {
                        activeSignRequest = ActiveSignRequest(proposal: proposal, action: .cancel)
                    }
                }
                if canExecute {
                    KitButton("Review execution", tone: .primary, wide: true, glyph: .play, testId: "s10-execute") {
                        activeSignRequest = ActiveSignRequest(proposal: proposal, action: .execute)
                    }
                }
            }

        case .repropose:
            KitButton(ProposalWords.proposeAgain, tone: .primary, wide: true, testId: "s10-repropose") {
                onRepropose?(proposal)
            }

        case .settlement:
            if let settlement = store.settlements[proposal.index.value] {
                HStack(spacing: 10) {
                    SettlementChip(kitSettlementState(for: settlement))
                    Spacer(minLength: 4)
                    if let ref = settlementReference(for: settlement) {
                        KeyText(ref)
                    }
                }
                .frame(maxWidth: .infinity, minHeight: 44)
                .kitTestId("s10-settlement")
            }

        case .rejected:
            HStack(spacing: 8) {
                Image(systemName: "minus.circle")
                    .foregroundStyle(.secondary)
                    .accessibilityHidden(true)
                Text(ProposalWords.rejectedNothingMoved)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(.secondary)
            }
            .frame(maxWidth: .infinity, minHeight: 44)
            .kitTestId("s10-finished")

        case .watch:
            HStack(spacing: 12) {
                Text(ProposalWords.connectToVote)
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                Spacer(minLength: 4)
                KitButton(ProposalWords.connect, tone: .primary, small: true, testId: "s10-connect") {
                    if let onConnect {
                        onConnect()
                    } else {
                        nav?.open("connect")
                    }
                }
            }
            .kitTestId("s10-watch")
        }
    }

    private func kitSettlementState(for settlement: Settlement) -> KitSettlementState {
        switch settlement {
        case .pending: return .pending
        case .filled: return .filled
        case .refundPending: return .refundPending
        case .refunded: return .refunded
        case .failed: return .failed
        }
    }

    private func settlementReference(for settlement: Settlement) -> String? {
        switch settlement {
        case .filled(let f): return f.fillSig?.value
        case .refunded(let r): return r.refundSig?.value
        case .pending(let p): return p.request.value
        case .refundPending(let r): return r.request.value
        case .failed: return nil
        }
    }

    // MARK: - Loading & Error States

    private var loadingSkeleton: some View {
        ProgressView("Verifying proposal")
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(TreasuryStyle.paper)
            .kitTestId("s10-loading")
    }

    private func errorState(message: String, switchSquadron: Bool = false) -> some View {
        List {
            if !switchSquadron { SubmissionStatusSection(store: store, index: proposalIndex) }
            Section {
                VStack(alignment: .leading, spacing: 12) {
                    HStack(alignment: .top, spacing: 10) {
                        Image(systemName: "exclamationmark.triangle.fill")
                            .foregroundStyle(.orange)
                            .accessibilityHidden(true)
                        Text(message)
                            .font(.body)
                            .foregroundStyle(.primary)
                    }
                    if switchSquadron {
                        if let nav {
                            KitButton("Choose squadron", tone: .secondary) { nav.open("squadrons") }
                        }
                    } else {
                        KitButton(ProposalWords.tryAgain, tone: .secondary, small: true) {
                            Task { await store.openProposals(index: proposalIndex) }
                        }
                    }
                }
                .padding(.vertical, 4)
                .kitTestId("s10-error")
            }
        }
        .treasuryList()
    }
}

/// Hosts `SignSheetView` with a `@StateObject` controller created per active sign request.
private struct SignSheetHost: View {
    let store: ProposalsStore
    let request: ActiveSignRequest
    let onClose: () -> Void
    let onConnect: (() -> Void)?
    let onOpenURL: ((URL) -> Void)?

    @StateObject private var controller: SignSessionController

    init(
        store: ProposalsStore,
        request: ActiveSignRequest,
        onClose: @escaping () -> Void,
        onConnect: (() -> Void)?,
        onOpenURL: ((URL) -> Void)?
    ) {
        self.store = store
        self.request = request
        self.onClose = onClose
        self.onConnect = onConnect
        self.onOpenURL = onOpenURL
        _controller = StateObject(wrappedValue: store.makeSignController(for: request))
    }

    var body: some View {
        #if DEBUG
        SignSheetView(
            controller: controller,
            onClose: onClose,
            onConnect: onConnect,
            onOpenURL: onOpenURL,
            nowOverrideMs: store.nowOverrideMs,
            previewHoldProgress: store.debugHoldProgressOverride
        )
        .onAppear {
            store.debugActiveSignController = controller
        }
        .task {
            await controller.load()
        }
        #else
        SignSheetView(
            controller: controller,
            onClose: onClose,
            onConnect: onConnect,
            onOpenURL: onOpenURL,
            nowOverrideMs: store.nowOverrideMs
        )
        .task {
            await controller.load()
        }
        #endif
    }
}
