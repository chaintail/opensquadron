import ChainCore
import SwiftUI
import UIKit

/// S11 Sign Sheet: one stock system sheet whose phases transition in place (checking, ready or
/// blocked, wallet hand-off, sending, result, and keeper settlement steps).
public struct SignSheetView: View {
    @ObservedObject private var controller: SignSessionController
    private let onClose: () -> Void
    private let onConnect: (() -> Void)?
    private let onOpenURL: ((URL) -> Void)?
    private let nowOverrideMs: Int64?
    private let previewHoldProgress: CGFloat?

    @Environment(\.openURL) private var openURL
    @Environment(\.proposalHandoffAllowed) private var handoffAllowed
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @State private var copiedSignature = false
    @State private var priceExpired = false
    @State private var positionExpired = false

    public init(
        controller: SignSessionController,
        onClose: @escaping () -> Void,
        onConnect: (() -> Void)? = nil,
        onOpenURL: ((URL) -> Void)? = nil,
        nowOverrideMs: Int64? = nil,
        previewHoldProgress: CGFloat? = nil
    ) {
        self.controller = controller
        self.onClose = onClose
        self.onConnect = onConnect
        self.onOpenURL = onOpenURL
        self.nowOverrideMs = nowOverrideMs
        self.previewHoldProgress = previewHoldProgress
    }

    public var body: some View {
        let phase = controller.phase
        let read = phase.read
        let actions = read?.actions ?? []
        let summary = actions.isEmpty ? nil : SignRules.summary(of: actions)

        ScrollView {
            SheetSurface(
                title: controller.action.placard,
                meta: "#\(controller.index)",
                heading: nil,
                onClose: phase.isBusy ? nil : onClose
            ) {
                VStack(alignment: .leading, spacing: 16) {
                    if !phase.isResult, let summary {
                        Text(KitNumber.keepUnits(summary))
                            .font(.title2.weight(.semibold).monospacedDigit())
                            .foregroundStyle(.primary)
                            .fixedSize(horizontal: false, vertical: true)
                            .kitTestId("s11-summary")
                    }
                    phaseBody(phase: phase, read: read, actions: actions, summary: summary)
                }
                .animation(KitMotion.normal, value: phase.phaseTag)
            }
        }
        .safeAreaInset(edge: .bottom) {
            actionFooter(phase: phase)
        }
        .background(TreasuryStyle.paper.ignoresSafeArea())
        .tint(TreasuryStyle.accent)
        .kitImmediateTouches()
        .interactiveDismissDisabled(phase.isBusy)
        .onAppear { controller.updateForeground(handoffAllowed) }
        .onChange(of: handoffAllowed) { controller.updateForeground($0) }
        .task(id: controller.swapReview?.marketQuote.started) {
            priceExpired = false
            guard let quote = controller.swapReview?.marketQuote else { return }
            while quote.isFresh() {
                do { try await Task.sleep(nanoseconds: 500_000_000) } catch { return }
            }
            if !Task.isCancelled { priceExpired = true }
        }
        .task(id: controller.jupiterReview?.desk.observedAt) {
            positionExpired = false
            guard let review = controller.jupiterReview else { return }
            while review.isCurrent(now: controller.nowProvider()) {
                do { try await Task.sleep(nanoseconds: 500_000_000) } catch { return }
            }
            if !Task.isCancelled { positionExpired = true }
        }
        .onOpenURL { url in
            _ = DeeplinkWalletManager.shared.handleRedirect(url)
        }
        .onDisappear {
            controller.invalidate()
        }
        .kitTestId("s11")
    }

    @ViewBuilder
    private func phaseBody(
        phase: SignPhase,
        read: VerifiedSigningRead?,
        actions: [DecodedAction],
        summary: String?
    ) -> some View {
        switch phase {
        case .checking:
            checkingBody(actions: actions)

        case .ready(let verifiedRead, _, let executeChecked, let changed):
            readyBody(read: verifiedRead, executeChecked: executeChecked, changed: changed)

        case .blocked(let verifiedRead, let reason):
            blockedBody(read: verifiedRead, reason: reason)

        case .error(let verifiedRead, let message):
            errorBody(read: verifiedRead, message: message)

        case .wallet(_, let walletName):
            walletBody(walletName: walletName)

        case .sending(_, let signature, let pendingSigner):
            sendingBody(signature: signature, pendingSigner: pendingSigner)

        case .done(let initialRead, let afterRead, let signature, let completedAtMs):
            doneBody(
                initialRead: initialRead,
                afterRead: afterRead,
                signature: signature,
                completedAtMs: completedAtMs,
                summary: summary
            )

        case .failed(_, let word, let message, let signature, let unsettled, let pendingSigner):
            failedBody(
                word: word,
                message: message,
                signature: signature,
                unsettled: unsettled,
                pendingSigner: pendingSigner
            )
        }
    }

    // MARK: - Checking

    private func checkingBody(actions: [DecodedAction]) -> some View {
        VStack(alignment: .leading, spacing: 16) {
            HStack(spacing: 10) {
                ProgressView()
                Text("Checking accounts on both endpoints")
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
            }
            .frame(maxWidth: .infinity, minHeight: 50)
            .kitCard(padding: 12)
            keyLineView
        }
    }

    // MARK: - Ready

    private func readyBody(read: VerifiedSigningRead, executeChecked: Bool, changed: Bool) -> some View {
        let needsAck = SignRules.needsAcknowledgement(action: controller.action, read: read, projection: controller.projection)
        let combinedFlags = read.flags
        let isConfig = read.txKind == .config || read.actions.contains(where: { $0.kind == "config" })

        return VStack(alignment: .leading, spacing: 14) {
            if changed {
                statusRow(
                    systemImage: "exclamationmark.triangle.fill",
                    tint: .orange,
                    text: "The proposal changed or the review expired. Read the latest details and hold again."
                )
                .kitTestId("s11-changed")
            }

            kvCard(actions: read.actions, vaultIndex: read.vaultIndex)
            PaymentNotes(actions: read.actions, proof: read.paymentReview)

            if let review = controller.swapReview {
                VerifiedSwapReview(
                    swap: review.swap, quote: review.marketQuote, effects: review.effects,
                    memberFee: review.feeLamports, purpose: review.action == .approve ? .approval : .execution
                )
            }

            if let review = controller.jupiterReview {
                VStack(alignment: .leading, spacing: TreasuryStyle.inset) {
                    JupiterTermsSummary(desk: review.desk, economics: review.economics,
                                        maximumPrice: review.maximumPrice, limit: review.limitPrice)
                    JupiterSourceAge(desk: review.desk)
                    JupiterFigure("Your network fee", SendAmount.sol(review.feeLamports))
                    JupiterSimulationDetails(desk: review.desk, rent: review.rent,
                                             request: review.requestAddress, escrow: review.escrow)
                    Text(review.desk.target.opening
                         ? "The vault can lose its USDC collateral if the short is liquidated."
                         : "The close applies to the full position at the time of the keeper fill.")
                        .font(.subheadline.weight(.semibold))
                        .fixedSize(horizontal: false, vertical: true)
                }
                .padding(TreasuryStyle.inset)
                .background(TreasuryStyle.raised, in: RoundedRectangle(cornerRadius: TreasuryStyle.radius))
                .kitTestId("s11-jupiter-review")
            }

            if !combinedFlags.isEmpty || (needsAck && isConfig) {
                warningsCard(
                    flags: combinedFlags,
                    showConfigNote: needsAck && isConfig
                )
            }

            if !read.actions.isEmpty {
                decodedActionsCard(read.actions)
            }

            simulationTagsRow(read: read, executeChecked: executeChecked)
            VerifiedReview(read: read, signer: controller.wallet?.identity)
        }
    }

    // MARK: - Blocked

    private func blockedBody(read: VerifiedSigningRead?, reason: SignBlockReason) -> some View {
        VStack(alignment: .leading, spacing: 14) {
            if let read {
                let combinedFlags = read.flags
                kvCard(actions: read.actions, vaultIndex: read.vaultIndex)
                PaymentNotes(actions: read.actions, proof: read.paymentReview)
                if !combinedFlags.isEmpty {
                    warningsCard(
                        flags: combinedFlags,
                        showConfigNote: false
                    )
                }
                if !read.actions.isEmpty {
                    decodedActionsCard(read.actions)
                }
                simulationTagsRow(read: read, executeChecked: false)
            }

            if case .endpoints(let endpoints) = reason, !endpoints.isEmpty {
                VStack(alignment: .leading, spacing: 8) {
                    Text("Endpoints checked")
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(.secondary)
                    ForEach(Array(endpoints.enumerated()), id: \.offset) { _, ep in
                        Text(URL(string: ep)?.host ?? ep)
                            .kitText(OSType.monoSmall, numeric: true)
                            .foregroundStyle(.primary)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .kitCard(padding: 14)
            }
        }
    }

    // MARK: - Error

    private func errorBody(read: VerifiedSigningRead?, message: String) -> some View {
        VStack(alignment: .leading, spacing: 14) {
            if let read {
                kvCard(actions: read.actions, vaultIndex: read.vaultIndex)
            }
            statusRow(systemImage: "exclamationmark.triangle.fill", tint: .orange, text: message)
                .kitTestId("s11-error")
        }
    }

    // MARK: - Sticky Action Footer

    @ViewBuilder
    private func actionFooter(phase: SignPhase) -> some View {
        switch phase {
        case .ready(let read, _, _, _):
            let unknownBlocked = (controller.action == .approve
                || controller.action == .execute
                || controller.action == .approveAndExecute)
                && SignRules.hasUnknownInstruction(read.actions, flags: read.flags)
            let needsAck = SignRules.needsAcknowledgement(action: controller.action, read: read, projection: controller.projection)
            let walletName = controller.wallet?.identity?.walletName ?? "wallet"
            let doneLabel = "Opening \(walletName)"
            let longHold = controller.hasMarketReview || SignRules.usesLongHold(action: controller.action, needsAck: needsAck)
            let isDanger = controller.action == .reject || (needsAck && controller.action.holdVerb == .approve)

            footerChrome {
                if unknownBlocked {
                    VStack(alignment: .leading, spacing: 6) {
                        NothingToSign(.unknownInstruction, testId: "s11-blocked")
                        Text("This proposal contains an instruction the app cannot decode. You can reject or cancel it, not approve or execute it.")
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                } else if controller.jupiterReview != nil && positionExpired {
                    Button("Refresh expired position check") { Task { await controller.load() } }
                        .buttonStyle(.borderedProminent)
                        .frame(minHeight: 44)
                        .kitTestId("s11-jupiter-refresh")
                } else if controller.swapReview != nil && priceExpired {
                    Button("Refresh expired price") { Task { await controller.load() } }
                        .buttonStyle(.borderedProminent)
                        .frame(minHeight: 44)
                        .kitTestId("s11-swap-refresh")
                } else {
                    if needsAck {
                        Toggle(isOn: $controller.acknowledged) {
                            Text("I read the warning above")
                                .font(.subheadline)
                                .foregroundStyle(.primary)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        .tint(.red)
                        .frame(minHeight: 44)
                        .kitTestId("s11-ack")
                    }

                    if let previewHoldProgress {
                        HoldFace(
                            controller.action.holdVerb,
                            object: "proposal \(controller.index)",
                            phase: .holding,
                            progress: previewHoldProgress,
                            danger: isDanger,
                            anyway: needsAck,
                            done: doneLabel
                        )
                        .kitTestId("s11-hold")
                    } else {
                        HoldToConfirm(
                            controller.action.holdVerb,
                            object: "proposal \(controller.index)",
                            long: longHold,
                            danger: isDanger,
                            anyway: needsAck,
                            done: doneLabel,
                            testId: "s11-hold"
                        ) {
                            Task { await controller.confirmHold() }
                        }
                        .disabled(!controller.canConfirmHold || (controller.hasMarketReview && !handoffAllowed))
                    }
                }

                keyLineView
            }

        case .blocked(_, let reason):
            footerChrome {
                switch reason {
                case .endpoints:
                    NothingToSign(.endpoints, testId: "s11-blocked")

                case .unknownInstruction:
                    VStack(alignment: .leading, spacing: 6) {
                        NothingToSign(.unknownInstruction, testId: "s11-blocked")
                        Text("This proposal contains an instruction the app cannot decode. You can reject or cancel it, not approve or execute it.")
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                            .fixedSize(horizontal: false, vertical: true)
                    }

                case .executeCheck(let detail):
                    VStack(alignment: .leading, spacing: 6) {
                        NothingToSign(.executeCheck, testId: "s11-blocked")
                        if let detail, !detail.isEmpty {
                            Text(detail)
                                .kitText(OSType.monoSmall, numeric: true)
                                .foregroundStyle(.secondary)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }

                case .locked(let releaseAtMs):
                    CountdownChip(executableAt: releaseAtMs, now: nowOverrideMs, testId: "s11-countdown")
                        .frame(maxWidth: .infinity, minHeight: 44)
                        .kitTestId("s11-blocked")

                case .tooLarge(let walletName, _, _, let webURL):
                    VStack(alignment: .leading, spacing: 10) {
                        HStack(spacing: 8) {
                            Image(systemName: "exclamationmark.triangle.fill")
                                .foregroundStyle(.orange)
                                .accessibilityHidden(true)
                            Text("Too large for \(walletName)")
                                .font(.subheadline.weight(.semibold))
                                .foregroundStyle(.primary)
                        }
                        .kitTestId("s11-too-large")
                        Text("This transaction exceeds \(walletName)'s deeplink size limit. Continue in the web app to sign it.")
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                            .fixedSize(horizontal: false, vertical: true)
                        KitButton("Continue in web app", tone: .primary, wide: true, testId: "s11-open-web") {
                            if let onOpenURL {
                                onOpenURL(webURL)
                            } else {
                                openURL(webURL)
                            }
                        }
                    }

                case .pendingSubmissionUnreadable(let detail, let signature, let pendingSigner, _, _):
                    VStack(alignment: .leading, spacing: 10) {
                        HStack(alignment: .top, spacing: 8) {
                            Image(systemName: "xmark.octagon.fill")
                                .foregroundStyle(.red)
                                .accessibilityHidden(true)
                            VStack(alignment: .leading, spacing: 4) {
                                Text("Pending record unreadable")
                                    .font(.subheadline.weight(.semibold))
                                    .foregroundStyle(.primary)
                                Text(detail)
                                    .font(.footnote)
                                    .foregroundStyle(.secondary)
                                    .fixedSize(horizontal: false, vertical: true)
                                if let pendingSigner {
                                    Text("Member \(KitTime.shortKey(pendingSigner))")
                                        .kitText(OSType.monoSmall, numeric: true)
                                        .foregroundStyle(.secondary)
                                }
                            }
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .kitTestId("s11-blocked")

                        if let signature, !signature.isEmpty {
                            signatureRow(signature: signature)
                        }

                        KitButton("Check status", tone: .secondary, wide: true, testId: "s11-recheck") {
                            Task { await controller.retry() }
                        }
                    }

                case .refused(let detail):
                    HStack(alignment: .top, spacing: 8) {
                        Image(systemName: "xmark.octagon.fill")
                            .foregroundStyle(.red)
                            .accessibilityHidden(true)
                        Text("\(detail) Nothing to sign.")
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(.primary)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .kitTestId("s11-blocked")

                case .closed(let text):
                    VStack(alignment: .leading, spacing: 10) {
                        Text(text)
                            .font(.subheadline.weight(.medium))
                            .foregroundStyle(.secondary)
                            .fixedSize(horizontal: false, vertical: true)
                            .kitTestId("s11-blocked")
                        if controller.wallet?.identity == nil, let onConnect {
                            KitButton("Connect", tone: .primary, wide: true) {
                                onConnect()
                            }
                        }
                    }
                }
                keyLineView
            }

        case .error:
            footerChrome {
                KitButton("Try again", tone: .secondary, wide: true, testId: "s11-retry") {
                    Task { await controller.retry() }
                }
                keyLineView
            }

        default:
            EmptyView()
        }
    }

    private func footerChrome<Content: View>(@ViewBuilder content: () -> Content) -> some View {
        VStack(spacing: 10) {
            Divider()
            VStack(spacing: 10) {
                content()
            }
            .padding(.horizontal, 16)
            .padding(.bottom, 12)
        }
        .background(.bar)
    }

    // MARK: - Wallet Hand-off

    private func walletBody(walletName: String) -> some View {
        VStack(alignment: .leading, spacing: 16) {
            HStack(spacing: 12) {
                Image(systemName: "wallet.pass")
                    .font(.title3)
                    .foregroundStyle(Color.accentColor)
                    .accessibilityHidden(true)
                Text("Confirm in \(walletName)")
                    .font(.headline)
                    .foregroundStyle(.primary)
                Spacer(minLength: 0)
                ProgressView()
            }
            .frame(maxWidth: .infinity, minHeight: 50)
            .kitCard(padding: 14)
            .kitTestId("s11-wallet")

            KitButton("Back", tone: .secondary, small: true, wide: true, testId: "s11-back") {
                Task { await controller.retry() }
            }

            keyLineView
        }
    }

    // MARK: - Sending

    private func sendingBody(signature: String, pendingSigner: String?) -> some View {
        VStack(alignment: .leading, spacing: 16) {
            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 12) {
                    ProgressView()
                    Text(pendingSigner == nil ? "Sending" : SignRules.otherMemberExecutionHeadline)
                        .font(.headline)
                        .foregroundStyle(.primary)
                }
                if let pendingSigner {
                    Text(SignRules.otherMemberExecutionPendingMessage(pendingSigner))
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                        .kitTestId("s11-other-member")
                } else {
                    Text("Checking confirmation on both endpoints.")
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .frame(maxWidth: .infinity, minHeight: 50, alignment: .leading)
            .kitCard(padding: 14)
            .kitTestId("s11-sending")

            if !signature.isEmpty {
                signatureRow(signature: signature)
            }
        }
    }

    // MARK: - Result (Passed)

    private func doneBody(
        initialRead: VerifiedSigningRead,
        afterRead: VerifiedSigningRead?,
        signature: String,
        completedAtMs: Int64,
        summary: String?
    ) -> some View {
        let isKeeperExecute = (controller.action == .execute || controller.action == .approveAndExecute)
            && SignRules.settlesByKeeper(initialRead.actions)
        let formationRead = (controller.action == .approve || controller.action == .reject) ? (afterRead ?? initialRead) : nil
        let nextExecutableAt: Int64? = {
            guard controller.action == .approve,
                  let afterRead,
                  afterRead.status == .approved,
                  afterRead.timeLockSec > 0
            else { return nil }
            let releaseChainMs = afterRead.executableAtMs ?? (afterRead.statusAtMs + afterRead.timeLockSec * 1000)
            return afterRead.localTime(forChainMs: releaseChainMs)
        }()

        return VStack(alignment: .leading, spacing: 16) {
            HStack(alignment: .center, spacing: 12) {
                Image(systemName: "checkmark.circle.fill")
                    .font(.largeTitle)
                    .foregroundStyle(.green)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 4) {
                    Text(isKeeperExecute ? "Request submitted" : controller.action.resultWord)
                        .kitText(OSType.title)
                        .foregroundStyle(.primary)
                    if let formationRead {
                        Formation(
                            FormationInput(
                                voters: formationRead.voters.count,
                                threshold: formationRead.threshold,
                                approved: formationRead.approved.count,
                                rejected: formationRead.rejected.count,
                                yourTurn: false,
                                isRejected: formationRead.status == .rejected
                            ),
                            freshIndex: controller.action == .approve ? max(0, formationRead.approved.count - 1) : nil,
                            testId: "s11-formation"
                        )
                    } else if let summary {
                        Text(summary)
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                            .lineLimit(2)
                    }
                }
            }
            .kitTestId("s11-result")

            if !isKeeperExecute {
                signatureRow(signature: signature)
            }

            if let nextExecutableAt {
                CountdownChip(executableAt: nextExecutableAt, now: nowOverrideMs, testId: "s11-countdown")
            }

            if isKeeperExecute {
                settlementStepsCard(
                    settlement: controller.settlement,
                    executeSig: signature,
                    sentAtMs: completedAtMs
                )
                if let jupiter = controller.jupiterReview {
                    ReviewKey("Jupiter request", jupiter.requestAddress)
                    Link("View request on Solana Explorer",
                         destination: ProposalModel.explorerAddressURL(jupiter.requestAddress))
                        .frame(minHeight: TreasuryStyle.target)
                    Text("Refresh Positions to check the keeper outcome. Verify a fill or a refund before proposing again.")
                        .font(.subheadline)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }

            if case .failed(let failedSettlement) = controller.settlement, failedSettlement.retryable,
               !initialRead.requiresJupiterProof {
                KitButton("Try execute again", tone: .primary, wide: true, testId: "s11-retry") {
                    Task { await controller.retry() }
                }
            }

            KitButton("Done", tone: .secondary, wide: true, testId: "s11-done", action: onClose)
        }
    }

    // MARK: - Result (Failed / Unsettled)

    private func failedBody(
        word: String,
        message: String,
        signature: String?,
        unsettled: Bool,
        pendingSigner: String?
    ) -> some View {
        VStack(alignment: .leading, spacing: 16) {
            HStack(alignment: .top, spacing: 12) {
                Image(systemName: unsettled ? "clock.badge.exclamationmark.fill" : "xmark.octagon.fill")
                    .font(.largeTitle)
                    .foregroundStyle(unsettled ? Color.orange : Color.red)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 4) {
                    Text(word)
                        .kitText(OSType.title)
                        .foregroundStyle(.primary)
                    Text(message)
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                        .kitTestId("s11-error-line")
                    if let pendingSigner {
                        Text("Member \(KitTime.shortKey(pendingSigner))")
                            .kitText(OSType.monoSmall, numeric: true)
                            .foregroundStyle(.secondary)
                            .kitTestId("s11-other-member")
                    }
                }
            }
            .kitTestId("s11-result")

            if let signature, !signature.isEmpty {
                signatureRow(signature: signature)
            }

            KitButton(unsettled ? "Check again" : "Try again", tone: .primary, wide: true, testId: "s11-retry") {
                Task { await controller.retry() }
            }
            KitButton("Done", tone: .secondary, wide: true, testId: "s11-done", action: onClose)
        }
    }

    // MARK: - Subviews

    @ViewBuilder
    private func kvCard(actions: [DecodedAction], vaultIndex: Int?) -> some View {
        let amount = SignRules.amount(of: actions)
        let label = VaultPaymentSummary(actions)?.grouped == true ? "Total payments" : "Amount"
        if amount != nil || vaultIndex != nil {
            VStack(alignment: .leading, spacing: 10) {
                if let amount {
                    if dynamicTypeSize.isAccessibilitySize {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(label)
                                .font(.subheadline)
                                .foregroundStyle(.secondary)
                            Text(amount)
                                .font(.body.weight(.semibold).monospacedDigit())
                                .foregroundStyle(.primary)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    } else {
                        LabeledContent(label) {
                            Text(amount)
                                .font(.body.weight(.semibold).monospacedDigit())
                                .foregroundStyle(.primary)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                }
                if amount != nil && vaultIndex != nil {
                    Divider()
                }
                if let vaultIndex {
                    if dynamicTypeSize.isAccessibilitySize {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("From")
                                .font(.subheadline)
                                .foregroundStyle(.secondary)
                            Text("Vault \(vaultIndex)")
                                .font(.body.monospacedDigit())
                                .foregroundStyle(.primary)
                        }
                    } else {
                        LabeledContent("From") {
                            Text("Vault \(vaultIndex)")
                                .font(.body.monospacedDigit())
                                .foregroundStyle(.primary)
                                .lineLimit(1)
                        }
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .kitCard(padding: 14)
            .kitTestId("s11-rows")
        }
    }

    private func decodedActionsCard(_ actions: [DecodedAction]) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            if actions.count > 1 {
                SectionHead("All \(actions.count) actions")
            }
            ForEach(Array(actions.enumerated()), id: \.offset) { idx, action in
                let desc = SignRules.describeAction(action)
                VStack(alignment: .leading, spacing: 4) {
                    if actions.count > 1 {
                        Text(KitNumber.keepUnits(PaymentNotes.actionTitle(action, fallback: desc.title)))
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(.primary)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    if case .config(let change) = action, change.op == .setRentCollector {
                        RentCollectionReview(change: change)
                    } else if !PaymentNotes.isSetup(action, actions: actions) {
                        ForEach(Array(desc.lines.enumerated()), id: \.offset) { _, line in
                            if !line.trimmingCharacters(in: .whitespaces).isEmpty {
                                formattedActionLine(line)
                            }
                        }
                    }
                    ExactActionReview(action: action)
                    if case .unknown(let unknown) = action {
                        rawUnknownBlock(unknown)
                    }
                }
                .kitTestId("s11-action-\(idx)")
                if idx + 1 < actions.count {
                    Divider()
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .kitCard(padding: 14)
        .kitTestId("s11-actions")
    }

    private func rawUnknownBlock(_ unknown: DecodedActionUnknown) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("Program")
                .font(.caption.weight(.semibold))
                .foregroundStyle(.secondary)
            KeyText(unknown.programId.value, full: true)
            Text("Accounts")
                .font(.caption.weight(.semibold))
                .foregroundStyle(.secondary)
            ForEach(Array(unknown.accounts.enumerated()), id: \.offset) { index, key in
                HStack(alignment: .center, spacing: 6) {
                    Text("\(index)")
                        .kitText(OSType.monoSmall, numeric: true)
                        .foregroundStyle(.secondary)
                    KeyText(key.pubkey.value)
                    if key.isSigner {
                        ToneTag("signer", tone: .you, showGlyph: false)
                    }
                    if key.isWritable {
                        ToneTag("writable", tone: .review, showGlyph: false)
                    }
                }
            }
            Text("Data")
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
        .padding(.top, 6)
        .kitTestId("s11-raw")
    }

    private func simulationTagsRow(read: VerifiedSigningRead, executeChecked: Bool) -> some View {
        VStack(alignment: .leading, spacing: TreasuryStyle.gap) {
            KitFlow(spacing: TreasuryStyle.gap, rowSpacing: TreasuryStyle.gap) {
                if controller.vaultChecked { KitTag(.simulatedAsVault) }
                if controller.voteChecked { ToneTag("Vote simulated", tone: .pass, showGlyph: true) }
                if executeChecked && controller.action == .execute {
                    KitTag(.executeCheckPassed, testId: "s11-exec-check")
                }
                if !controller.voteChecked && !executeChecked { KitTag(.notSimulated) }
                if read.stale { KitTag(.stale) }
            }
            if controller.action == .approve {
                Text("This signs an approval. Execution is a separate transaction.")
                    .font(.footnote)
                    .foregroundStyle(TreasuryStyle.muted)
            }
            if SignRules.settlesByKeeper(read.actions) {
                Text("A successful simulation does not guarantee a keeper fill.")
                    .font(.footnote)
                    .foregroundStyle(TreasuryStyle.muted)
            }
        }
    }

    private func warningsCard(flags: [RiskFlag], showConfigNote: Bool) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            ForEach(Array(flags.enumerated()), id: \.offset) { idx, flag in
                let isDanger = flag.severity == .danger
                HStack(alignment: .top, spacing: 10) {
                    Image(systemName: isDanger ? "xmark.octagon.fill" : "exclamationmark.triangle.fill")
                        .foregroundStyle(isDanger ? Color.red : Color.orange)
                        .accessibilityHidden(true)
                    VStack(alignment: .leading, spacing: 4) {
                        Text(SignRules.flagTitle(for: flag.code))
                            .font(.subheadline.weight(.semibold))
                            .foregroundStyle(.primary)
                        ForEach(flag.evidence.keys.sorted(), id: \.self) { key in
                            if let val = flag.evidence[key] {
                                HStack(alignment: .firstTextBaseline, spacing: 6) {
                                    Text(SignRules.evidenceLabel(key))
                                        .font(.caption)
                                        .foregroundStyle(.secondary)
                                    Text(val)
                                        .fixedSize(horizontal: false, vertical: true)
                                        .textSelection(.enabled)
                                        .kitText(SignRules.looksLikeAddress(val) ? OSType.monoSmall : OSType.caption, numeric: true)
                                        .foregroundStyle(.primary)
                                }
                            }
                        }
                    }
                }
                .kitTestId("s11-flag-\(flag.code.rawValue)")
                if idx + 1 < flags.count || showConfigNote {
                    Divider()
                }
            }

            if showConfigNote {
                HStack(alignment: .top, spacing: 10) {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .foregroundStyle(.orange)
                        .accessibilityHidden(true)
                    Text("This changes the squadron's settings")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(.primary)
                }
                .kitTestId("s11-flag-config")
            }
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color.red.opacity(0.08), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .kitTestId("s11-warnings")
    }

    private func signatureRow(signature: String) -> some View {
        HStack(spacing: 8) {
            Text(KitTime.shortKey(signature))
                .kitText(OSType.identifier, numeric: true)
                .foregroundStyle(.primary)
                .lineLimit(1)
                .textSelection(.enabled)
            Spacer(minLength: 4)
            Button {
                UIPasteboard.general.string = signature
                copiedSignature = true
                DispatchQueue.main.asyncAfter(deadline: .now() + KitMotion.seconds(KitMotion.highlightDurationMs)) {
                    copiedSignature = false
                }
            } label: {
                Text(copiedSignature ? "Copied" : "Copy")
                    .font(.subheadline.weight(.semibold))
                    .frame(minHeight: 44)
                    .padding(.horizontal, 6)
            }
            .buttonStyle(.plain)
            .foregroundStyle(copiedSignature ? Color.green : Color.accentColor)
            .kitTestId("s11-copy")

            Button {
                let url = SignRules.explorerTransactionURL(signature)
                if let onOpenURL {
                    onOpenURL(url)
                } else {
                    openURL(url)
                }
            } label: {
                Text("Explorer")
                    .font(.subheadline.weight(.semibold))
                    .frame(minHeight: 44)
                    .padding(.horizontal, 6)
            }
            .buttonStyle(.plain)
            .foregroundStyle(Color.accentColor)
            .kitTestId("s11-explorer")
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 4)
        .background(Color(.secondarySystemGroupedBackground), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .kitTestId("s11-signature")
    }

    private func settlementStepsCard(settlement: Settlement?, executeSig: String, sentAtMs: Int64) -> some View {
        let nowMs = nowOverrideMs ?? controller.nowProvider()
        let timeString = KitTime.clock(at: sentAtMs, now: nowMs)
        let pending: SettlementPending? = {
            if case .pending(let p) = settlement { return p }
            return nil
        }()
        let requestAddress: String? = {
            switch settlement {
            case .pending(let p): return p.request.value
            case .refundPending(let r): return r.request.value
            default: return nil
            }
        }()
        let keeperStepState: StepBadgeState = (settlement == nil || pending != nil) ? .active : .done

        return VStack(alignment: .leading, spacing: 12) {
            settlementStepRow(
                state: .done,
                title: "Request sent",
                trailing: timeString,
                detail: "execute \(KitTime.shortKey(executeSig))",
                testId: "s11-step-request"
            )
            Divider()
            settlementStepRow(
                state: keeperStepState,
                title: settlement == nil ? "Keeper status unverified" : "Waiting for keeper",
                trailing: pending.map { "expires in\(KitNumber.nbsp)\(KitTime.countdown(ms: max(0, $0.expiresAt - nowMs)))" },
                detail: requestAddress.map { "request \(KitTime.shortKey($0))" },
                testId: "s11-step-keeper"
            )
            Divider()
            switch settlement {
            case nil:
                settlementStepRow(
                    state: .todo,
                    title: "Check settlement",
                    trailing: nil,
                    detail: "Execution alone cannot confirm a fill or a refund.",
                    testId: "s11-step-fill"
                )
            case .pending:
                settlementStepRow(
                    state: .todo,
                    title: "Filled",
                    trailing: nil,
                    detail: "The position changes when a keeper fills the request.",
                    testId: "s11-step-fill"
                )
            case .filled(let filled):
                settlementStepRow(
                    state: .done,
                    title: "Filled",
                    trailing: nil,
                    detail: filled.fillSig.map { "fill \(KitTime.shortKey($0.value))" },
                    testId: "s11-step-fill"
                )
            case .refundPending:
                settlementStepRow(
                    state: .active,
                    title: "Refund pending",
                    trailing: nil,
                    detail: nil,
                    testId: "s11-step-fill"
                )
            case .refunded(let refunded):
                let detail = refunded.refundSig.map { "\(refunded.reason)\nrefund \(KitTime.shortKey($0.value))" } ?? refunded.reason
                settlementStepRow(
                    state: .done,
                    title: "Refunded",
                    trailing: nil,
                    detail: detail,
                    testId: "s11-step-fill"
                )
            case .failed(let failed):
                settlementStepRow(
                    state: .stop,
                    title: "Failed",
                    trailing: nil,
                    detail: failed.code,
                    testId: "s11-step-fill"
                )
            }
        }
        .kitCard(padding: 14)
        .kitTestId("s11-settlement")
    }

    private enum StepBadgeState {
        case done, active, todo, stop
    }

    private func settlementStepRow(
        state: StepBadgeState,
        title: String,
        trailing: String?,
        detail: String?,
        testId: String
    ) -> some View {
        HStack(alignment: .top, spacing: 10) {
            Group {
                switch state {
                case .done:
                    Image(systemName: "checkmark.circle.fill")
                        .foregroundStyle(.green)
                case .active:
                    Image(systemName: "clock.fill")
                        .foregroundStyle(Color.accentColor)
                case .todo:
                    Image(systemName: "circle")
                        .foregroundStyle(.secondary)
                case .stop:
                    Image(systemName: "xmark.octagon.fill")
                        .foregroundStyle(.red)
                }
            }
            .font(.body)
            .accessibilityHidden(true)

            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 8) {
                    Text(title)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(state == .todo ? .secondary : .primary)
                        .lineLimit(1)
                    Spacer(minLength: 4)
                    if let trailing {
                        Text(trailing)
                            .kitText(OSType.monoSmall, numeric: true)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                    }
                }
                if let detail {
                    Text(detail)
                        .kitText(OSType.monoSmall, numeric: true)
                        .foregroundStyle(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
        }
        .kitTestId(testId)
    }

    private func statusRow(systemImage: String, tint: Color, text: String) -> some View {
        HStack(alignment: .top, spacing: 10) {
            Image(systemName: systemImage)
                .foregroundStyle(tint)
                .accessibilityHidden(true)
            Text(text)
                .font(.subheadline.weight(.medium))
                .foregroundStyle(.primary)
                .fixedSize(horizontal: false, vertical: true)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .kitCard(padding: 14)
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
                Text(last)
                    .fixedSize(horizontal: false, vertical: true)
                    .textSelection(.enabled)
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

    @ViewBuilder
    private var keyLineView: some View {
        if let identity = controller.wallet?.identity {
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 6) {
                    Image(systemName: "iphone")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .accessibilityHidden(true)
                    Text("Signs with \(identity.walletName), key \(KitTime.shortKey(identity.publicKey))")
                        .kitText(OSType.monoSmall, numeric: true)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                }
                VStack(spacing: 2) {
                    Text("Signs with \(identity.walletName)")
                        .kitText(OSType.monoSmall)
                        .foregroundStyle(.secondary)
                    Text("key \(KitTime.shortKey(identity.publicKey))")
                        .kitText(OSType.monoSmall, numeric: true)
                        .foregroundStyle(.secondary)
                }
            }
            .frame(maxWidth: .infinity, alignment: .center)
            .kitTestId("s11-key")
        }
    }


}
