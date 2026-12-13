import ChainCore
import Foundation

/// One signing action opened in S11.
public enum SignSheetAction: String, CaseIterable, Hashable, Identifiable, Sendable {
    case approve
    case reject
    case cancel
    case execute
    case approveAndExecute

    public var id: String { rawValue }

    public var placard: String {
        switch self {
        case .approve: return "Approve"
        case .reject: return "Reject"
        case .cancel: return "Cancel"
        case .execute: return "Execute"
        case .approveAndExecute: return "Approve and execute"
        }
    }

    public var resultWord: String {
        switch self {
        case .approve: return "Approved"
        case .reject: return "Rejected"
        case .cancel: return "Cancelled"
        case .execute, .approveAndExecute: return "Executed"
        }
    }

    public var holdVerb: HoldVerb {
        switch self {
        case .approve, .approveAndExecute: return .approve
        case .reject: return .reject
        case .cancel: return .cancel
        case .execute: return .execute
        }
    }

    public var slug: String {
        switch self {
        case .approve: return "approve"
        case .reject: return "reject"
        case .cancel: return "cancel"
        case .execute: return "execute"
        case .approveAndExecute: return "approve-and-execute"
        }
    }

    public var executesProposal: Bool {
        self == .execute || self == .approveAndExecute
    }

    public init?(slug: String) {
        switch slug {
        case "approve": self = .approve
        case "reject": self = .reject
        case "cancel": self = .cancel
        case "execute": self = .execute
        case "approve-and-execute": self = .approveAndExecute
        default: return nil
        }
    }
}

/// Why the hold is locked or withheld. Endpoint mismatch, unknown instructions, failed execute checks
/// and unreadable pending submission records can never be acknowledged.
public enum SignBlockReason: Equatable, Sendable {
    case endpoints(endpoints: [String])
    case unknownInstruction
    case executeCheck(detail: String?)
    case locked(releaseAtMs: Int64)
    case tooLarge(walletName: String, byteLength: Int, limit: Int, webURL: URL)
    case linkTooLarge(walletName: String, byteLength: Int, limit: Int, webURL: URL)
    case pendingSubmissionUnreadable(
        detail: String,
        signature: String?,
        pendingSigner: String?,
        rawEntry: String?,
        wholeStoreCorrupt: Bool
    )
    case refused(String)
    case closed(String)
}

/// The proposal as this device read and decoded it from two independent RPC endpoints.
public struct VerifiedSigningRead: Equatable, Sendable {
    var requiresJupiterProof: Bool {
        if verifiedState?.resolvedInstructions.contains(where: { $0.programId == JupiterPerpsDecoder.programId }) == true {
            return true
        }
        return actions.contains { action in
            switch action {
            case .perpOpen(let open): return open.venue == .jupiter
            case .perpClose(let close): return close.venue == .jupiter
            default: return false
            }
        }
    }

    var jupiterRestriction: JupiterPositionError? {
        guard requiresJupiterProof else { return nil }
        guard actions.count == 1, let action = actions.first else { return .batch }
        switch action {
        case .perpOpen(let open):
            return open.venue == .jupiter && open.side == .short && open.market == "SOL" ? nil : .direction
        case .perpClose(let close):
            return close.venue == .jupiter && close.sizeBase == nil && close.sizeUsd == nil ? nil : .partial
        default: return .batch
        }
    }

    var requiresSwapProof: Bool {
        actions.contains(where: { $0.kind == "swap" }) ||
        verifiedState?.resolvedInstructions.contains(where: { $0.programId == JupiterSwap.program }) == true
    }

    public let endpoints: [String]
    public let slot: UInt64
    public let multisig: String
    public let index: String
    public let txKind: ProposalViewKind
    public let status: ProposalStatus
    public let stale: Bool
    public let statusAtMs: Int64
    public let executableAtMs: Int64?
    public let threshold: Int
    public let timeLockSec: Int64
    public let rejectCutoff: Int
    public let voters: [String]
    public let executors: [String]
    public let approved: [String]
    public let rejected: [String]
    public let cancelled: [String]
    public let vaultIndex: Int?
    public let vaultAddress: String?
    public let actions: [DecodedAction]
    public let flags: [RiskFlag]
    public let payloadHashHex: String
    public let chainNowMs: Int64
    public let readAtMs: Int64
    public let verifiedState: VerifiedProposalState?
    public let paymentReview: StoredPaymentReview?

    var paymentsVerified: Bool {
        guard let summary = VaultPaymentSummary(actions), summary.payments.count > 1 else { return true }
        guard let paymentReview, let state = verifiedState else { return false }
        return paymentReview.summary == summary && paymentReview.vault == vaultAddress &&
            paymentReview.instructions == state.resolvedInstructions && paymentReview.payloadHash == payloadHashHex &&
            state.multisigAddress == multisig && state.transactionIndex == index &&
            state.accountRead.endpoints == endpoints && ByteCodec.sha256Hex(state.vaultTransactionData) == payloadHashHex
    }

    public init(
        endpoints: [String],
        slot: UInt64,
        multisig: String,
        index: String,
        txKind: ProposalViewKind,
        status: ProposalStatus,
        stale: Bool,
        statusAtMs: Int64,
        executableAtMs: Int64?,
        threshold: Int,
        timeLockSec: Int64,
        rejectCutoff: Int,
        voters: [String],
        executors: [String],
        approved: [String],
        rejected: [String],
        cancelled: [String],
        vaultIndex: Int?,
        vaultAddress: String?,
        actions: [DecodedAction],
        flags: [RiskFlag],
        payloadHashHex: String,
        chainNowMs: Int64,
        readAtMs: Int64,
        verifiedState: VerifiedProposalState? = nil,
        paymentReview: StoredPaymentReview? = nil
    ) {
        self.endpoints = endpoints
        self.slot = slot
        self.multisig = multisig
        self.index = index
        self.txKind = txKind
        self.status = status
        self.stale = stale
        self.statusAtMs = statusAtMs
        self.executableAtMs = executableAtMs
        self.threshold = threshold
        self.timeLockSec = timeLockSec
        self.rejectCutoff = rejectCutoff
        self.voters = voters
        self.executors = executors
        self.approved = approved
        self.rejected = rejected
        self.cancelled = cancelled
        self.vaultIndex = vaultIndex
        self.vaultAddress = vaultAddress
        self.actions = actions
        self.flags = flags
        self.payloadHashHex = payloadHashHex
        self.chainNowMs = chainNowMs
        self.readAtMs = readAtMs
        self.verifiedState = verifiedState
        self.paymentReview = paymentReview
    }

    public func chainTime(localNowMs: Int64) -> Int64 {
        chainNowMs + (localNowMs - readAtMs)
    }

    public func localTime(forChainMs chainInstantMs: Int64) -> Int64 {
        chainInstantMs - chainNowMs + readAtMs
    }
}

/// Outcome of the signing-path two-endpoint account verification read.
public enum SignReadOutcome: Equatable, Sendable {
    case verified(VerifiedSigningRead)
    case endpointMismatch(endpoints: [String])
}

/// In-place phases of the S11 sign sheet.
public enum SignPhase: Equatable, Sendable {
    case checking
    case ready(read: VerifiedSigningRead, prepared: UnsignedTransaction, executeChecked: Bool, changed: Bool)
    case blocked(read: VerifiedSigningRead?, reason: SignBlockReason)
    case error(read: VerifiedSigningRead?, message: String)
    case wallet(read: VerifiedSigningRead, walletName: String)
    /// In-flight transaction being broadcast or reconciled across both independent RPC endpoints.
    /// When `pendingSigner != nil`, the pending execution belongs to another member (AND-13).
    case sending(read: VerifiedSigningRead?, signature: String, pendingSigner: String? = nil)
    case done(read: VerifiedSigningRead, after: VerifiedSigningRead?, signature: String, completedAtMs: Int64)
    /// Failed or unsettled outcome. When `unsettled == true`, the transaction may still land and
    /// requires re-checking both RPC endpoints rather than retrying a new wallet signature.
    case failed(
        read: VerifiedSigningRead?,
        word: String,
        message: String,
        signature: String?,
        unsettled: Bool = false,
        pendingSigner: String? = nil
    )

    public var read: VerifiedSigningRead? {
        switch self {
        case .checking: return nil
        case .ready(let read, _, _, _): return read
        case .blocked(let read, _): return read
        case .error(let read, _): return read
        case .wallet(let read, _): return read
        case .sending(let read, _, _): return read
        case .done(let read, _, _, _): return read
        case .failed(let read, _, _, _, _, _): return read
        }
    }

    public var isBusy: Bool {
        switch self {
        case .wallet, .sending: return true
        default: return false
        }
    }

    public var isResult: Bool {
        switch self {
        case .done, .failed: return true
        default: return false
        }
    }

    public var phaseTag: String {
        switch self {
        case .checking: return "checking"
        case .ready: return "ready"
        case .blocked: return "blocked"
        case .error: return "error"
        case .wallet: return "wallet"
        case .sending: return "sending"
        case .done: return "done"
        case .failed: return "failed"
        }
    }
}

/// Pure rules for S11 gating, warning acknowledgement, wording and exact-amount presentation.
public enum SignRules {
    private static let wording = WordingRenderer()
    private static let setupKinds: Set<String> = [
        "compute.budget",
        "token.account.create",
        "memo",
        "perp.account",
    ]
    private static let quietKinds: Set<String> = [
        "compute.budget",
        "memo",
    ]
    static let unverifiedPayments = "Every payment, account and token precision must match on both providers before you can approve or execute."

    /// True when any instruction could not be decoded locally into a known semantic action.
    /// Unknown instructions cannot be approved or executed, even with an acknowledgement toggle.
    public static func hasUnknownInstruction(
        _ actions: [DecodedAction],
        flags: [RiskFlag] = []
    ) -> Bool {
        actions.contains(where: { $0.kind == "unknown" })
            || flags.contains(where: { $0.code == .UNKNOWN_PROGRAM })
    }

    public static func blockFor(
        action: SignSheetAction,
        read: VerifiedSigningRead,
        memberKey: String,
        nowMs: Int64
    ) -> SignBlockReason? {
        guard read.endpoints.count == 2, Set(read.endpoints).count == 2 else {
            return .endpoints(endpoints: read.endpoints)
        }
        if (action == .approve || action == .execute) && read.actions.isEmpty {
            return .refused("No instructions were decoded.")
        }
        let isVoter = read.voters.contains(memberKey)
        let isExecutor = read.executors.contains(memberKey)

        if read.status == .executed {
            return .closed("Executed. Nothing to sign.")
        }
        if read.status == .rejected || read.status == .cancelled {
            return .closed("Rejected. Nothing moved.")
        }

        switch action {
        case .approve, .reject:
            guard isVoter else {
                return .closed("Your key cannot vote on this squadron. Nothing to sign.")
            }
            if read.stale {
                return .closed("Stale. A settings change replaced this proposal. Nothing to sign.")
            }
            if read.status != .active {
                if read.status == .approved && read.approved.contains(memberKey) {
                    return .closed(waitingText(read: read))
                }
                return .closed("This proposal is not open for votes. Nothing to sign.")
            }
            if action == .approve && read.approved.contains(memberKey) {
                return .closed(waitingText(read: read))
            }
            if action == .reject && read.rejected.contains(memberKey) {
                return .closed("You rejected this proposal. Nothing to sign.")
            }
            if action == .approve && hasUnknownInstruction(read.actions, flags: read.flags) {
                return .unknownInstruction
            }
            if action == .approve && !read.paymentsVerified { return .refused(unverifiedPayments) }
            if action == .approve, let reason = read.jupiterRestriction { return .refused(reason.localizedDescription) }
            return nil

        case .cancel:
            guard isVoter else {
                return .closed("Your key cannot vote on this squadron. Nothing to sign.")
            }
            if read.status != .approved {
                return .closed("Only an approved proposal can run or be cancelled. Nothing to sign.")
            }
            if read.cancelled.contains(memberKey) {
                return .closed("You voted to cancel. Nothing to sign.")
            }
            return nil

        case .execute:
            guard isExecutor else {
                return .closed("Your key cannot execute for this squadron. Nothing to sign.")
            }
            if read.status != .approved {
                return .closed("Only an approved proposal can run or be cancelled. Nothing to sign.")
            }
            if read.txKind == .config && read.stale {
                return .closed("Stale. A settings change replaced this proposal. Nothing to sign.")
            }
            if hasUnknownInstruction(read.actions, flags: read.flags) {
                return .unknownInstruction
            }
            if !read.paymentsVerified { return .refused(unverifiedPayments) }
            if let reason = read.jupiterRestriction { return .refused(reason.localizedDescription) }
            let releaseChainMs = read.executableAtMs ?? (read.statusAtMs + read.timeLockSec * 1000)
            if read.chainTime(localNowMs: nowMs) < releaseChainMs {
                return .locked(releaseAtMs: read.localTime(forChainMs: releaseChainMs))
            }
            return nil

        case .approveAndExecute:
            if hasUnknownInstruction(read.actions, flags: read.flags) {
                return .unknownInstruction
            }
            return .closed("Approve first, then review execution separately.")
        }
    }

    private static func waitingText(read: VerifiedSigningRead) -> String {
        let more = max(0, read.threshold - read.approved.count)
        return more == 1 ? "You approved. Waiting on 1 more." : "You approved. Waiting on \(more) more."
    }

    /// True when the signer must toggle "I read the warning above" before the hold unlocks.
    /// Reject and cancel never require an extra warning acknowledgement.
    /// Unknown instructions are blocked outright by `blockFor` and never become signable via acknowledgement.
    public static func needsAcknowledgement(
        action: SignSheetAction,
        read: VerifiedSigningRead,
        projection: ProposalView? = nil
    ) -> Bool {
        if action == .reject || action == .cancel { return false }
        if read.requiresJupiterProof { return true }
        if let payments = VaultPaymentSummary(read.actions), payments.grouped,
           payments.repeated || payments.total == nil { return true }
        if read.flags.contains(where: { flag in
            flag.severity == .danger
                || flag.code == .AGENT_CONFIG_PROPOSAL
                || flag.code == .NONCE_USE
                || flag.code == .AUTHORITY_CHANGE
                || flag.code == .VAULT_TAKEOVER
                || flag.code == .TOKEN_DELEGATE_OR_CLOSE
        }) {
            return true
        }
        return read.txKind == .config || read.actions.contains(where: { $0.kind == "config" })
    }

    /// Reconciles decoded config actions when the spending-limit baseline could not be fully read
    /// from both endpoints so an unreadable baseline is always described as "effect unknown" and
    /// never as "No change" or "no effect".
    public static func reconcileConfigActions(
        configActions: [ConfigAction],
        decodedActions: [DecodedActionConfig],
        verifiedSpendingLimits: Set<String>,
        confirmedAbsentSpendingLimits: Set<String>,
        spendingLimitsEnumerated: Bool
    ) -> [DecodedAction] {
        var seenVerifiedRemovals = Set<String>()
        return zip(configActions, decodedActions).map { rawAction, decoded in
            switch rawAction {
            case .removeSpendingLimit(let payload):
                let addr = payload.spendingLimit.value
                if verifiedSpendingLimits.contains(addr) {
                    if seenVerifiedRemovals.insert(addr).inserted {
                        if spendingLimitsEnumerated {
                            return .config(decoded)
                        }
                        return .config(
                            DecodedActionConfig(
                                op: decoded.op,
                                before: stripSpendingLimitCountPrefix(decoded.before),
                                after: stripSpendingLimitCountPrefix(decoded.after)
                            )
                        )
                    } else {
                        // A second removal of an already-verified limit removed earlier in this same proposal.
                        return .config(
                            DecodedActionConfig(
                                op: decoded.op,
                                before: spendingLimitsEnumerated ? decoded.before : "spending limit \(addr) already removed by an earlier action",
                                after: decoded.after
                            )
                        )
                    }
                }
                if confirmedAbsentSpendingLimits.contains(addr) {
                    return .config(
                        DecodedActionConfig(
                            op: decoded.op,
                            before: spendingLimitsEnumerated ? decoded.before : "spending limit \(addr) not found on chain",
                            after: decoded.after
                        )
                    )
                }
                // Baseline could not be read from both endpoints: never claim "No change" / "no effect".
                return .config(
                    DecodedActionConfig(
                        op: decoded.op,
                        before: "spending limit \(addr) could not be read from both endpoints",
                        after: "effect unknown; spending limit \(addr) could not be read from both endpoints"
                    )
                )

            case .removeMember:
                guard !spendingLimitsEnumerated else { return .config(decoded) }
                if decoded.after.hasPrefix("No change:") {
                    return .config(decoded)
                }
                return .config(
                    DecodedActionConfig(
                        op: decoded.op,
                        before: decoded.before,
                        after: "\(decoded.after); spending-limit effect unknown (existing spending limits could not be read from both endpoints)"
                    )
                )

            case .addSpendingLimit:
                guard !spendingLimitsEnumerated else { return .config(decoded) }
                let detailSuffix: String
                if let range = decoded.after.range(of: "; new: ") {
                    detailSuffix = String(decoded.after[range.lowerBound...])
                } else {
                    detailSuffix = ""
                }
                return .config(
                    DecodedActionConfig(
                        op: decoded.op,
                        before: "existing spending limits could not be read from both endpoints",
                        after: "effect unknown on existing spending limits\(detailSuffix)"
                    )
                )

            default:
                return .config(decoded)
            }
        }
    }

    private static func stripSpendingLimitCountPrefix(_ text: String) -> String {
        guard let range = text.range(of: "; ") else { return text }
        let prefix = text[..<range.lowerBound]
        if prefix.hasSuffix("spending limit") || prefix.hasSuffix("spending limits") {
            return String(text[range.upperBound...])
        }
        return text
    }

    /// Extended hold applies to reject and any acknowledged warning; execute uses the normal hold.
    public static func usesLongHold(action: SignSheetAction, needsAck: Bool) -> Bool {
        action == .reject || needsAck
    }

    public static func settlesByKeeper(_ actions: [DecodedAction]) -> Bool {
        actions.contains { action in
            switch action {
            case .perpOpen(let payload): return payload.settle == .keeper
            case .perpClose(let payload): return payload.settle == .keeper
            default: return false
            }
        }
    }

    public static func mainAction(_ actions: [DecodedAction]) -> DecodedAction? {
        actions.first { !setupKinds.contains($0.kind) } ?? actions.first
    }

    /// Renders one summary line from ChainCore's shared wording table.
    public static func summary(of actions: [DecodedAction]) -> String {
        if let payments = VaultPaymentSummary(actions), payments.grouped { return payments.title }
        guard let main = mainAction(actions) else { return "No actions" }
        let title = describeAction(main).title
        let extra = actions.filter { $0 != main && !quietKinds.contains($0.kind) }.count
        if extra == 0 { return title }
        return "\(title), and \(extra) more \(extra == 1 ? "action" : "actions")"
    }

    /// Renders title and lines for one action using ChainCore's wording table.
    public static func describeAction(_ action: DecodedAction) -> WordingDescription {
        if case .transfer(let item) = action {
            let recipient = KitTime.shortKey(item.to.value).replacingOccurrences(of: "…", with: "...")
            return WordingDescription(
                key: action.kind, title: "Send \(VaultPaymentSummary.amount(item)) to \(recipient)", lines: []
            )
        }
        if case .config(let change) = action, change.op == .setRentCollector {
            let title = (try? wording.describe(action).title) ?? "Change rent collection"
            let review = RentCollectionChange(change)
            return WordingDescription(
                key: action.kind, title: title,
                lines: ["Current collector · " + review.before, "After execution · " + review.after, review.effect]
            )
        }
        if let rendered = try? wording.describe(action) {
            return WordingDescription(
                key: rendered.key,
                title: keepHyphenatedNames(rendered.title),
                lines: rendered.lines.map(keepHyphenatedNames)
            )
        }
        return WordingDescription(key: action.kind, title: action.kind, lines: [])
    }

    /// Exact unrounded figure shown on the sign sheet so what is shown is never rounded away.
    public static func exactFigure(_ value: String, minPlaces: Int) -> String {
        let fractionDigits = value.split(separator: ".", maxSplits: 1, omittingEmptySubsequences: false).dropFirst().first?.count ?? 0
        guard fractionDigits <= 18 else { return value }
        let places = max(minPlaces, fractionDigits)
        guard let parts = try? KitNumber.decimalParts(value, places: places, rounding: .towardZero) else {
            return value
        }
        let sign = (parts.negative && !parts.zero) ? KitNumber.minus : ""
        let body = parts.fraction.isEmpty ? parts.whole : "\(parts.whole).\(parts.fraction)"
        return "\(sign)\(body)"
    }

    /// "Amount" row on S11: exact value with its unit on one line, or nil if no amount moves.
    public static func amount(of actions: [DecodedAction]) -> String? {
        if let payments = VaultPaymentSummary(actions), payments.grouped { return payments.total }
        guard let main = mainAction(actions) else { return nil }
        let nbsp = KitNumber.nbsp
        switch main {
        case .transfer(let payload):
            return VaultPaymentSummary.amount(payload)
        case .swap(let payload):
            return exactToken(payload.sellAmount.value, asset: payload.sell)
        case .perpOpen(let payload):
            return perpAmount(market: payload.market, side: payload.side, sizeBase: payload.sizeBase, sizeUsd: payload.sizeUsd)
        case .perpClose(let payload):
            return perpAmount(market: payload.market, side: payload.side, sizeBase: payload.sizeBase, sizeUsd: payload.sizeUsd)
        case .perpCollateral(let payload):
            return exactToken(payload.amount.value, asset: payload.asset)
        default:
            return nil
        }
    }

    private static func exactToken(_ value: String, asset: AssetRef) -> String {
        let unit = asset.symbol ?? (asset.mint.value == "SOL" ? "SOL" : KitTime.shortKey(asset.mint.value))
        let places = KitNumber.tokenPlaces(unit, decimals: Int(asset.decimals))
        return "\(exactFigure(value, minPlaces: places))\(KitNumber.nbsp)\(unit)"
    }

    private static func perpAmount(market: String, side: Side, sizeBase: Exact?, sizeUsd: Exact?) -> String? {
        let nbsp = KitNumber.nbsp
        let base = market.split(separator: "-").first.map(String.init) ?? market
        if let sizeBase {
            let places = KitNumber.tokenPlaces(base, decimals: 9)
            return "\(exactFigure(sizeBase.value, minPlaces: places))\(nbsp)\(base)\(nbsp)\(side.rawValue)"
        }
        if let sizeUsd {
            return "$\(exactFigure(sizeUsd.value, minPlaces: 2))\(nbsp)\(side.rawValue)"
        }
        return nil
    }

    public static func sameShown(_ a: VerifiedSigningRead, _ b: VerifiedSigningRead) -> Bool {
        a.payloadHashHex == b.payloadHashHex
            && a.endpoints == b.endpoints
            && a.verifiedState?.resolvedInstructions == b.verifiedState?.resolvedInstructions
            && a.verifiedState?.vaultTransactionData == b.verifiedState?.vaultTransactionData
            && a.paymentReview == b.paymentReview
            && a.vaultAddress == b.vaultAddress
            && a.statusAtMs == b.statusAtMs
            && a.executableAtMs == b.executableAtMs
            && a.rejectCutoff == b.rejectCutoff
            && a.voters == b.voters
            && a.executors == b.executors
            && a.approved == b.approved
            && a.rejected == b.rejected
            && a.cancelled == b.cancelled
            && a.multisig == b.multisig
            && a.index == b.index
            && a.txKind == b.txKind
            && a.vaultIndex == b.vaultIndex
            && a.status == b.status
            && a.stale == b.stale
            && a.threshold == b.threshold
            && a.timeLockSec == b.timeLockSec
            && a.actions == b.actions
            && a.flags == b.flags
    }

    /// Joins hyphenated names ("SOL-PERP") with a non-breaking hyphen so lines never split them.
    public static func keepHyphenatedNames(_ text: String) -> String {
        var out = ""
        let chars = Array(text)
        out.reserveCapacity(chars.count)
        for i in chars.indices {
            if chars[i] == "-",
               i > 0, i + 1 < chars.count,
               chars[i - 1].isLetter || chars[i - 1].isNumber,
               chars[i + 1].isLetter || chars[i + 1].isNumber
            {
                out.append("\u{2011}")
            } else {
                out.append(chars[i])
            }
        }
        return out
    }

    public static func webProposalURL(host: String? = nil, multisig: String, index: String) -> URL {
        // Only the configured web origin is trusted. The native /p/ shortcut
        // does not select a proposal in the web router.
        let trusted = ShellRegistry.webHost
        let base = URL(string: "https://\(trusted)")!
        guard host == nil || host?.lowercased() == trusted.lowercased(),
              (try? Base58.decodePublicKey(multisig)) != nil,
              let n = UInt64(index), n > 0, String(n) == index else { return base }
        return base.appendingPathComponent("s").appendingPathComponent(multisig)
            .appendingPathComponent("proposals").appendingPathComponent(index)
    }

    static func handoffNotice(_ reason: SignBlockReason) -> String {
        let refusal: SignWalletError
        switch reason {
        case .tooLarge(_, let bytes, let limit, _): refusal = .payloadTooLarge(byteLength: bytes, limit: limit)
        case .linkTooLarge(_, let bytes, let limit, _): refusal = .linkTooLarge(byteLength: bytes, limit: limit)
        default: return ""
        }
        return refusal.localizedDescription + " Review this same proposal on \(ShellRegistry.webHost) with a browser wallet."
    }

    public static func explorerTransactionURL(_ signature: String) -> URL {
        URL(string: "https://explorer.solana.com/tx/\(signature)")!
    }

    public static func flagTitle(for code: RiskCode) -> String {
        switch code {
        case .VAULT_TAKEOVER: return "Vault ownership changes"
        case .AUTHORITY_CHANGE: return "Account authority changes"
        case .TOKEN_DELEGATE_OR_CLOSE: return "Token delegate or close"
        case .AGENT_CONFIG_PROPOSAL: return "Agent proposes a settings change"
        case .ORPHANED_SPENDING_LIMIT: return "Spending limit left without members"
        case .PRICE_TOLERANCE_EXCEEDED: return "Price outside tolerance"
        case .PROVIDER_SPREAD_HIGH: return "Price sources disagree"
        case .DATA_STALE: return "Price data is old"
        case .UNKNOWN_PROGRAM: return "Unknown program"
        case .NEW_RECIPIENT: return "New recipient"
        case .DUPLICATE_PAYMENT: return "Same payment as before"
        case .TREASURY_SHARE_HIGH: return "Large share of the treasury"
        case .SIMULATION_FAILED: return "Simulation failed"
        case .SIMULATION_CONTRADICTED: return "Simulation contradicts the proposal"
        case .ENDPOINT_MISMATCH: return "Endpoints disagree"
        case .STALES_PENDING_PROPOSALS: return "Makes open proposals stale"
        case .POLICY_BREACH: return "Breaks a policy rule"
        case .TOKEN_SECURITY: return "Token security warning"
        case .PRICE_BAND_PASSED: return "Price limit passed"
        case .NONCE_USE: return "Uses a durable nonce"
        case .HEALTH: return "Squadron health"
        }
    }

    public static func evidenceLabel(_ key: String) -> String {
        var spaced = ""
        let chars = Array(key)
        for i in chars.indices {
            let c = chars[i]
            if i > 0 && c.isUppercase && (chars[i - 1].isLowercase || chars[i - 1].isNumber) {
                spaced.append(" ")
            }
            spaced.append(c.lowercased())
        }
        guard let first = spaced.first else { return key }
        return first.uppercased() + spaced.dropFirst()
    }

    public static let transactionUnknownHeadline = "Check proposal"
    public static let transactionUnknownMessage = "Transaction status is unknown. Check again."
    public static let transactionExpiredHeadline = "Expired"
    public static let transactionExpiredMessage = "The transaction expired before it landed. Try again."
    public static let otherMemberExecutionHeadline = "Another member is executing"
    public static let otherMemberExecutionExpiredHeadline = "Another member's execution expired"
    public static let otherMemberExecutionFailedHeadline = "Another member's execution failed"

    public static func otherMemberExecutionPendingMessage(_ member: String) -> String {
        "Another member (\(KitTime.shortKey(member))) has an execution in flight. Checking status."
    }

    public static func otherMemberExecutionUnknownMessage(_ member: String) -> String {
        "Another member (\(KitTime.shortKey(member))) has an execution in flight. Status is unknown, check again."
    }

    public static func otherMemberExecutionExpiredMessage(_ member: String) -> String {
        "Another member (\(KitTime.shortKey(member))) submitted an execution that expired before landing. Try again to execute."
    }

    public static func otherMemberExecutionFailedMessage(_ member: String) -> String {
        "Another member (\(KitTime.shortKey(member))) submitted an execution that failed on chain. Try again to execute."
    }

    public static func unreadablePendingDetail(
        _ conflict: UnreadablePendingConflict,
        connectedSigner: String?
    ) -> String {
        if conflict.wholeStoreCorrupt {
            return "Stored pending submission data on this device could not be read. Signing is blocked until storage is checked."
        }
        if let pendingSigner = conflict.pendingSigner,
           let connectedSigner,
           pendingSigner != connectedSigner
        {
            return "Another member (\(KitTime.shortKey(pendingSigner))) has an execution record that could not be read in full. Check status before executing."
        }
        if conflict.signature != nil {
            return "A pending submission record on this device could not be read in full. Check status on both endpoints before signing again."
        }
        return "A pending submission record on this device could not be read in full. Signing is blocked until it can be checked."
    }

    public static func looksLikeAddress(_ value: String) -> Bool {
        guard (32...44).contains(value.count) else { return false }
        return value.allSatisfy { ch in
            ("1"..."9").contains(ch) || ("A"..."H").contains(ch) || ("J"..."N").contains(ch)
                || ("P"..."Z").contains(ch) || ("a"..."k").contains(ch) || ("m"..."z").contains(ch)
        }
    }
}
