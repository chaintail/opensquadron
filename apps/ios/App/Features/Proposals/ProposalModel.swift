import ChainCore
import Foundation

/// The key reading S09 and S10. A connected wallet can sign; watch-only reads only.
public struct ProposalViewer: Equatable, Hashable, Sendable {
    public let key: String?
    public let canSign: Bool
    public let walletName: String?

    public init(key: String? = nil, canSign: Bool = false, walletName: String? = nil) {
        self.key = key
        self.canSign = canSign
        self.walletName = walletName
    }

    public var isWatchOnly: Bool {
        !canSign || key == nil
    }
}

public enum ProposalTab: String, CaseIterable, Hashable, Identifiable, Sendable {
    case needs
    case active
    case history

    public var id: String { rawValue }

    public var label: String {
        switch self {
        case .needs: return ProposalWords.needs
        case .active: return ProposalWords.active
        case .history: return ProposalWords.history
        }
    }

    public var testId: String {
        "s09-tab-\(rawValue)"
    }
}

public enum ProposalKindWord: String, CaseIterable, Hashable, Sendable {
    case send = "Send"
    case mixed = "Mixed actions"
    case swap = "Swap"
    case hedge = "Hedge"
    case close = "Close"
    case settingsChange = "Settings change"
    case unknown = "Unknown"
}

public enum ProposalVerdict: Equatable, Sendable {
    case pass
    case review
    case stop
}

public struct ProposalSimView: Equatable, Sendable {
    public let verdict: ProposalVerdict
    public let title: String
    public let lines: [String]
    public let tags: [KitTagId]
}

public struct ProposalStatusView: Equatable, Sendable {
    public let word: String
    public let tone: TagTone
}

public struct ProposalChangeRow: Identifiable, Equatable, Sendable {
    public let id: String
    public let account: String
    public let asset: String
    public let change: String
    public let isPositive: Bool
    public let before: String?
    public let after: String?
    public let gaugeBefore: String?
    public let gaugeAfter: String?
}

public enum ProposalVoteState: Equatable, Sendable {
    case approved
    case rejected
    case you
    case notYet

    public var word: String {
        switch self {
        case .approved: return ProposalWords.approved
        case .rejected: return ProposalWords.rejected
        case .you: return ProposalWords.waitingOnYou
        case .notYet: return ProposalWords.notYet
        }
    }
}

public struct ProposalApprovalRow: Identifiable, Equatable, Sendable {
    public let id: String
    public let key: String
    public let label: String
    public let isYou: Bool
    public let state: ProposalVoteState
}

public enum ProposalDockState: Equatable, Sendable {
    case none
    case vote(flagged: Bool, approveExecute: Bool)
    case unknownBlocked(canReject: Bool, canCancel: Bool)
    case mismatch
    case waiting(more: Int)
    case locked(executableAtMs: Int64, canCancel: Bool)
    case ready(canExecute: Bool, canCancel: Bool)
    case execFailed(reason: String?)
    case repropose
    case settlement
    case rejected
    case watch
}

public enum ProposalRawKey: Equatable, Hashable, Sendable {
    case pubkey(String, isSigner: Bool, isWritable: Bool)
    case lookup(table: String, entry: Int, isWritable: Bool)

    public var isSigner: Bool {
        if case .pubkey(_, let signer, _) = self { return signer }
        return false
    }

    public var isWritable: Bool {
        switch self {
        case .pubkey(_, _, let writable): return writable
        case .lookup(_, _, let writable): return writable
        }
    }
}

public struct ProposalRawInstruction: Identifiable, Equatable, Sendable {
    public let id: Int
    public let programId: ProposalRawKey
    public let keys: [ProposalRawKey]
    public let dataHex: String
}

/// Optional read-path market context enriching S10's venue section (never trusted for signing).
public struct ProposalVenueContext: Equatable, Sendable {
    public let markPrice: ReadingExact?
    public let position: PerpPosition?
    public let exposureLine: ExposureLine?

    public init(
        markPrice: ReadingExact? = nil,
        position: PerpPosition? = nil,
        exposureLine: ExposureLine? = nil
    ) {
        self.markPrice = markPrice
        self.position = position
        self.exposureLine = exposureLine
    }
}

public struct ProposalVenueRow: Identifiable, Equatable, Sendable {
    public let id: String
    public let label: String
    public let value: String
    public let source: KitSource?
    public let observedAtMs: Int64?
    public let stale: Bool
}

public struct ProposalVenueSummary: Equatable, Sendable {
    public let venue: VenueId
    public let venueName: String
    public let isExperimental: Bool
    public let rows: [ProposalVenueRow]
    public let exposureAsset: String?
    public let exposureBeforeValue: String?
    public let exposureBeforeText: String?
    public let exposureBeforePct: String?
    public let exposureAfterValue: String?
    public let exposureAfterText: String?
    public let exposureAfterPct: String?
}

/// Pure rules for S09 and S10 over generated contract models.
public enum ProposalModel {
    private static let setupKinds: Set<String> = [
        "compute.budget",
        "memo",
        "account.create",
        "token.account.create",
        "perp.account",
        "perp.collateral",
    ]
    private static let months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
    private static let solDecimals = 9
    public static let priceFreshMs: Int64 = 60_000

    public static func voters(in snapshot: SquadronSnapshot) -> [Member] {
        snapshot.members.filter(\.vote)
    }

    public static func member(in snapshot: SquadronSnapshot, key: String?) -> Member? {
        guard let key else { return nil }
        return snapshot.members.first { $0.key.value == key }
    }

    /// A permission mask describes capabilities. Both people and hosted
    /// agents can hold a Propose-only key.
    static func proposeOnly(_ member: Member?) -> Bool {
        guard let member else { return false }
        return member.initiate && !member.vote && !member.execute
    }

    public static func isOpen(_ p: ProposalView) -> Bool {
        p.status == .active || p.status == .approved
    }

    public static func isFinished(_ p: ProposalView) -> Bool {
        p.status == .executed || p.status == .rejected || p.status == .cancelled
    }

    public static func hasVoted(_ p: ProposalView, key: String) -> Bool {
        p.approved.contains { $0.value == key } || p.rejected.contains { $0.value == key }
    }

    public static func isUnlocked(_ p: ProposalView, nowMs: Int64) -> Bool {
        guard p.status == .approved else { return false }
        guard let executableAt = p.executableAt else { return true }
        return executableAt <= nowMs
    }

    /// True when the proposal includes any instruction that could not be decoded locally.
    public static func hasUnknownInstruction(_ p: ProposalView) -> Bool {
        SignRules.hasUnknownInstruction(p.actions, flags: p.flags)
    }

    /// True when the proposal requires an explicit acknowledgement before approval.
    public static func isFlagged(_ p: ProposalView) -> Bool {
        if p.flags.contains(where: { flag in
            flag.severity == .danger
                || flag.code == .AGENT_CONFIG_PROPOSAL
                || flag.code == .NONCE_USE
                || flag.code == .UNKNOWN_PROGRAM
                || flag.code == .AUTHORITY_CHANGE
                || flag.code == .VAULT_TAKEOVER
                || flag.code == .TOKEN_DELEGATE_OR_CLOSE
        }) {
            return true
        }
        if p.simulation?.verdict == .contradicted { return true }
        return p.kind == .config || p.actions.contains(where: { $0.kind == "config" })
    }

    public static func warningFlag(_ p: ProposalView) -> RiskFlag? {
        p.flags.first { $0.severity == .danger } ?? p.flags.first { $0.severity == .warn }
    }

    public static func needsYou(
        _ p: ProposalView,
        snapshot: SquadronSnapshot,
        viewer: ProposalViewer,
        nowMs: Int64
    ) -> Bool {
        if viewer.isWatchOnly || p.stale { return false }
        guard let me = member(in: snapshot, key: viewer.key) else { return false }
        if p.status == .active {
            return me.vote && !hasVoted(p, key: me.key.value)
        }
        if p.status == .approved {
            return me.execute && p.kind == .vault && isUnlocked(p, nowMs: nowMs) && !hasUnknownInstruction(p)
        }
        return false
    }

    public static func visibleTabs(for viewer: ProposalViewer) -> [ProposalTab] {
        viewer.isWatchOnly ? [.active, .history] : [.needs, .active, .history]
    }

    public static func inTab(
        _ tab: ProposalTab,
        proposal p: ProposalView,
        snapshot: SquadronSnapshot,
        viewer: ProposalViewer,
        nowMs: Int64
    ) -> Bool {
        switch tab {
        case .needs: return needsYou(p, snapshot: snapshot, viewer: viewer, nowMs: nowMs)
        case .active: return isOpen(p)
        case .history: return isFinished(p)
        }
    }

    public static func sortedByIndexDesc(_ proposals: [ProposalView]) -> [ProposalView] {
        proposals.sorted { a, b in
            let x = UInt64(a.index.value) ?? 0
            let y = UInt64(b.index.value) ?? 0
            if x != y { return x > y }
            return a.index.value > b.index.value
        }
    }

    public static func stripState(_ p: ProposalView, needs: Bool, nowMs: Int64) -> StripState {
        if p.status == .executed { return .executed }
        if p.status == .rejected || p.status == .cancelled { return .rejected }
        if isFlagged(p) { return .flagged }
        if needs && p.status == .active { return .you }
        if isUnlocked(p, nowMs: nowMs) { return .ready }
        return .waiting
    }

    public static func leadAction(_ p: ProposalView) -> DecodedAction? {
        p.actions.first { !setupKinds.contains($0.kind) } ?? p.actions.first
    }

    public static func title(_ p: ProposalView) -> String {
        if let payments = VaultPaymentSummary(p.actions), payments.grouped { return payments.title }
        guard let lead = leadAction(p) else { return "#\(p.index.value)" }
        return SignRules.describeAction(lead).title
    }

    public static func kindWord(_ p: ProposalView) -> ProposalKindWord {
        if p.kind == .config { return .settingsChange }
        if VaultPaymentSummary(p.actions)?.hasOtherActions == true { return .mixed }
        guard let lead = leadAction(p) else { return .unknown }
        switch lead {
        case .transfer: return .send
        case .swap: return .swap
        case .perpOpen, .perpCollateral, .perpAccount: return .hedge
        case .perpClose: return .close
        case .config: return .settingsChange
        default: return .unknown
        }
    }

    public static func isKeeper(_ p: ProposalView) -> Bool {
        SignRules.settlesByKeeper(p.actions)
    }

    public static func baseSymbol(of market: String) -> String {
        market.split(separator: "-").first.map(String.init) ?? market
    }

    private static func assetLabel(_ asset: AssetRef) -> String {
        asset.symbol ?? (asset.mint.value == "SOL" ? "SOL" : KitTime.shortKey(asset.mint.value))
    }

    public static func perpBase(sizeBase: Exact?, sizeUsd: Exact?, mark: String?) -> String? {
        if let sizeBase { return sizeBase.value }
        if let sizeUsd, let mark, ((try? KitNumber.compare(mark, "0")) ?? 0) > 0 {
            return ExactDecimalMath.divide(sizeUsd.value, by: mark, places: 4, rounding: .towardZero)
        }
        return nil
    }

    public static func perpNotional(sizeBase: Exact?, sizeUsd: Exact?, mark: String?) -> String? {
        if let sizeUsd { return sizeUsd.value }
        if let sizeBase, let mark {
            return ExactDecimalMath.multiply(sizeBase.value, mark)
        }
        return nil
    }

    public static func stripAmount(_ p: ProposalView) -> String? {
        if let payments = VaultPaymentSummary(p.actions), payments.grouped { return payments.total }
        guard let lead = leadAction(p) else { return nil }
        switch lead {
        case .transfer(let payload):
            return VaultPaymentSummary.amount(payload)
        case .swap(let payload):
            return try? KitNumber.tokenAmount(payload.sellAmount.value, symbol: assetLabel(payload.sell), decimals: Int(payload.sell.decimals), .halfEven)
        case .perpOpen(let payload):
            if let base = payload.sizeBase {
                return try? KitNumber.tokenAmount(base.value, symbol: baseSymbol(of: payload.market), decimals: solDecimals, .halfEven)
            }
            return payload.sizeUsd.flatMap { try? KitNumber.usd($0.value, .halfEven) }
        case .perpClose(let payload):
            if let base = payload.sizeBase {
                return try? KitNumber.tokenAmount(base.value, symbol: baseSymbol(of: payload.market), decimals: solDecimals, .halfEven)
            }
            return payload.sizeUsd.flatMap { try? KitNumber.usd($0.value, .halfEven) }
        case .perpCollateral(let payload):
            return try? KitNumber.tokenAmount(payload.amount.value, symbol: assetLabel(payload.asset), decimals: Int(payload.asset.decimals), .halfEven)
        default:
            return nil
        }
    }

    public static func amountLine(_ p: ProposalView, mark: String? = nil) -> String? {
        if let payments = VaultPaymentSummary(p.actions), payments.grouped { return payments.total }
        guard let lead = leadAction(p) else { return nil }
        switch lead {
        case .perpOpen(let payload):
            return perpAmountLine(market: payload.market, side: payload.side, sizeBase: payload.sizeBase, sizeUsd: payload.sizeUsd, mark: mark)
        case .perpClose(let payload):
            return perpAmountLine(market: payload.market, side: payload.side, sizeBase: payload.sizeBase, sizeUsd: payload.sizeUsd, mark: mark)
        default:
            return stripAmount(p)
        }
    }

    private static func perpAmountLine(
        market: String,
        side: Side,
        sizeBase: Exact?,
        sizeUsd: Exact?,
        mark: String?
    ) -> String? {
        let base = perpBase(sizeBase: sizeBase, sizeUsd: sizeUsd, mark: mark)
        let notional = perpNotional(sizeBase: sizeBase, sizeUsd: sizeUsd, mark: mark)
        var parts: [String] = []
        if let base,
           let formatted = try? KitNumber.tokenAmount(base, symbol: baseSymbol(of: market), decimals: solDecimals, .halfEven)
        {
            parts.append("\(formatted) \(side.rawValue)")
        }
        if let notional, let usdText = try? KitNumber.usd(notional, .halfEven) {
            parts.append("\(usdText) notional")
        }
        return parts.isEmpty ? nil : parts.joined(separator: ", ")
    }

    public static func simView(_ p: ProposalView) -> ProposalSimView {
        if p.simulation?.verdict == .contradicted {
            return ProposalSimView(
                verdict: .stop,
                title: ProposalWords.contradicted,
                lines: [ProposalWords.verdictContradicted],
                tags: [.contradicted]
            )
        }
        if p.simulation?.verdict != .confirmed {
            return ProposalSimView(
                verdict: .review,
                title: ProposalWords.notSimulated,
                lines: [ProposalWords.verdictNone],
                tags: [.notSimulated]
            )
        }
        if isKeeper(p) {
            return ProposalSimView(
                verdict: .pass,
                title: ProposalWords.requestSimulated,
                lines: [ProposalWords.verdictVaultLine, ProposalWords.verdictKeeperFill],
                tags: [.requestSimulated, .fillByKeeper]
            )
        }
        return ProposalSimView(
            verdict: .pass,
            title: ProposalWords.simulatedAsVault,
            lines: [ProposalWords.verdictVaultLine],
            tags: [.simulatedAsVault]
        )
    }

    public static func stripChecks(_ p: ProposalView, snapshot: SquadronSnapshot) -> [StripCheck] {
        var out: [StripCheck] = []
        if let flag = warningFlag(p) {
            out.append(StripCheck(SignRules.flagTitle(for: flag.code), tone: flag.severity == .danger ? .stop : .review))
        }
        if !isFinished(p) {
            let sim = simView(p)
            let tone: CheckTone = sim.verdict == .pass ? .pass : (sim.verdict == .stop ? .stop : .review)
            for tag in sim.tags {
                if tag == .fillByKeeper {
                    out.append(StripCheck(ProposalWords.fillByKeeper, tone: .none))
                } else {
                    out.append(StripCheck(sim.title, tone: tone))
                }
            }
        }
        if p.stale {
            out.append(StripCheck(ProposalWords.stale, tone: .none))
        }
        return Array(out.prefix(3))
    }

    public static func statusView(_ p: ProposalView, needs: Bool) -> ProposalStatusView? {
        if p.stale && !isFinished(p) {
            return ProposalStatusView(word: ProposalWords.stale, tone: .muted)
        }
        switch p.status {
        case .active:
            return ProposalStatusView(word: ProposalWords.voting, tone: needs ? .you : .ink)
        case .approved:
            return ProposalStatusView(word: ProposalWords.approved, tone: .pass)
        case .rejected:
            return ProposalStatusView(word: ProposalWords.rejected, tone: .stop)
        case .executed:
            return ProposalStatusView(word: ProposalWords.executed, tone: .pass)
        case .cancelled:
            return ProposalStatusView(word: ProposalWords.cancelled, tone: .muted)
        case .draft:
            return ProposalStatusView(word: ProposalWords.draft, tone: .muted)
        }
    }

    public static func stripAge(atMs: Int64, nowMs: Int64, timeZone: TimeZone = .current) -> String {
        let diff = max(0, nowMs - atMs)
        if diff < 60_000 { return ProposalWords.now }
        if diff < 24 * 3_600_000 { return KitTime.age(ms: diff) }
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = timeZone
        let comps = cal.dateComponents([.day, .month], from: Date(timeIntervalSince1970: TimeInterval(atMs) / 1000))
        let month = months[max(0, min(11, (comps.month ?? 1) - 1))]
        return "\(comps.day ?? 0)\(KitNumber.nbsp)\(month)"
    }

    public static func dayHeader(atMs: Int64, nowMs: Int64, timeZone: TimeZone = .current) -> String {
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = timeZone
        let a = cal.dateComponents([.year, .month, .day], from: Date(timeIntervalSince1970: TimeInterval(atMs) / 1000))
        let n = cal.dateComponents([.year, .month, .day], from: Date(timeIntervalSince1970: TimeInterval(nowMs) / 1000))
        if a.year == n.year && a.month == n.month && a.day == n.day {
            return ProposalWords.today
        }
        let month = months[max(0, min(11, (a.month ?? 1) - 1))]
        return "\(a.day ?? 0)\(KitNumber.nbsp)\(month)"
    }

    public static func timeLockLine(snapshot: SquadronSnapshot) -> String? {
        guard snapshot.timeLockSec > 0 else { return nil }
        let idx = max(0, min(ProposalWords.ordinals.count - 1, Int(snapshot.threshold) - 1))
        let wait = KitTime.age(ms: snapshot.timeLockSec * 1000)
        return ProposalWords.timeLock(wait: wait, ordinal: ProposalWords.ordinals[idx])
    }

    public static func changeRows(
        _ p: ProposalView,
        snapshot: SquadronSnapshot,
        mark: String? = nil
    ) -> [ProposalChangeRow] {
        let hasKeeperOpen = isKeeper(p) && p.actions.contains(where: {
            if case .perpOpen = $0 { return true }
            return false
        })

        var rows: [ProposalChangeRow] = []
        if let sim = p.simulation, sim.verdict == .confirmed {
            let grouped = VaultPaymentSummary(p.actions)?.grouped == true
            for (idx, diff) in sim.diffs.enumerated() {
                let symbol = grouped ? VaultPaymentSummary.unit(diff.asset) : assetLabel(diff.asset)
                let decimals = Int(diff.asset.decimals)
                guard let beforeExact = try? KitNumber.rawToExact(diff.before.value, decimals: decimals),
                      let afterExact = try? KitNumber.rawToExact(diff.after.value, decimals: decimals) else { continue }
                let delta = ExactDecimalMath.subtract(afterExact, beforeExact)
                let cmpDelta = (try? KitNumber.compare(delta, "0")) ?? 0
                let big = ((try? KitNumber.compare(beforeExact, afterExact)) ?? 0) >= 0 ? beforeExact : afterExact

                let accountName: String
                if let vault = snapshot.vaults.first(where: { $0.address == diff.account }) {
                    accountName = ProposalWords.vault(Int(vault.index))
                } else {
                    accountName = KitTime.shortKey(diff.account.value)
                }

                let assetText = (hasKeeperOpen && cmpDelta < 0)
                    ? "\(symbol), \(ProposalWords.heldUntilFill)"
                    : symbol
                let changeText = grouped ? (cmpDelta > 0 ? "+" : "") + delta + " " + symbol :
                    ((try? KitNumber.tokenAmount(delta, symbol: symbol, decimals: decimals, .halfEven, sign: .always)) ?? delta)
                let beforeText = grouped ? beforeExact + " " + symbol :
                    (try? KitNumber.tokenAmount(beforeExact, symbol: symbol, decimals: decimals, .halfEven))
                let afterText = grouped ? afterExact + " " + symbol :
                    (try? KitNumber.tokenAmount(afterExact, symbol: symbol, decimals: decimals, .halfEven))

                rows.append(
                    ProposalChangeRow(
                        id: "d\(idx)",
                        account: accountName,
                        asset: assetText,
                        change: changeText,
                        isPositive: cmpDelta > 0,
                        before: beforeText,
                        after: afterText,
                        gaugeBefore: ExactDecimalMath.percentOf(beforeExact, whole: big),
                        gaugeAfter: ExactDecimalMath.percentOf(afterExact, whole: big)
                    )
                )
            }
        }

        if hasKeeperOpen {
            for (idx, action) in p.actions.enumerated() {
                guard case .perpOpen(let payload) = action,
                      let base = perpBase(sizeBase: payload.sizeBase, sizeUsd: payload.sizeUsd, mark: mark)
                else { continue }
                let symbol = baseSymbol(of: payload.market)
                let changeText = (try? KitNumber.tokenAmount(base, symbol: symbol, decimals: solDecimals, .halfEven, sign: .always)) ?? base
                rows.append(
                    ProposalChangeRow(
                        id: "p\(idx)",
                        account: ProposalWords.position(ProposalWords.venueName(payload.venue)),
                        asset: SignRules.keepHyphenatedNames("\(payload.market) \(payload.side.rawValue)"),
                        change: changeText,
                        isPositive: true,
                        before: nil,
                        after: nil,
                        gaugeBefore: nil,
                        gaugeAfter: nil
                    )
                )
            }
        }

        return rows
    }

    public static func venueSummary(
        for p: ProposalView,
        context: ProposalVenueContext = ProposalVenueContext()
    ) -> ProposalVenueSummary? {
        let perp: (venue: VenueId, market: String, side: Side, sizeBase: Exact?, sizeUsd: Exact?, collateral: DecodedActionPerpOpenCollateral?, limitPrice: Exact, isOpenAction: Bool)? = {
            for action in p.actions {
                switch action {
                case .perpOpen(let payload):
                    return (payload.venue, payload.market, payload.side, payload.sizeBase, payload.sizeUsd, payload.collateral, payload.limitPrice, true)
                case .perpClose(let payload):
                    return (payload.venue, payload.market, payload.side, payload.sizeBase, payload.sizeUsd, nil, payload.limitPrice, false)
                default:
                    continue
                }
            }
            return nil
        }()
        guard let perp else { return nil }

        let asset = baseSymbol(of: perp.market)
        let markValue = context.markPrice?.value.value
        let base = perpBase(sizeBase: perp.sizeBase, sizeUsd: perp.sizeUsd, mark: markValue)

        var rows: [ProposalVenueRow] = [
            ProposalVenueRow(id: "market", label: ProposalWords.market, value: SignRules.keepHyphenatedNames(perp.market), source: nil, observedAtMs: nil, stale: false),
            ProposalVenueRow(id: "side", label: ProposalWords.side, value: perp.side == .short ? ProposalWords.short : ProposalWords.long, source: nil, observedAtMs: nil, stale: false),
        ]

        if let base, let formatted = try? KitNumber.tokenAmount(base, symbol: asset, decimals: solDecimals, .halfEven) {
            rows.append(ProposalVenueRow(id: "size", label: ProposalWords.size, value: formatted, source: nil, observedAtMs: nil, stale: false))
        } else if let usdSize = perp.sizeUsd, let formatted = try? KitNumber.usd(usdSize.value, .halfEven) {
            rows.append(ProposalVenueRow(id: "size", label: ProposalWords.size, value: formatted, source: nil, observedAtMs: nil, stale: false))
        }

        if let collateral = perp.collateral,
           let formatted = try? KitNumber.tokenAmount(collateral.amount.value, symbol: assetLabel(collateral.asset), decimals: Int(collateral.asset.decimals), .halfEven)
        {
            rows.append(ProposalVenueRow(id: "collateral", label: ProposalWords.collateral, value: formatted, source: nil, observedAtMs: nil, stale: false))
        }

        if let limitFormatted = try? KitNumber.usd(perp.limitPrice.value, .halfEven) {
            rows.append(ProposalVenueRow(id: "limit", label: ProposalWords.limitPrice, value: limitFormatted, source: nil, observedAtMs: nil, stale: false))
        }

        if let reading = context.markPrice, let fillFormatted = try? KitNumber.usd(reading.value.value, .halfEven) {
            let source = KitSource(rawValue: reading.source.rawValue) ?? ProposalWords.kitSource(for: perp.venue)
            rows.append(
                ProposalVenueRow(
                    id: "fill",
                    label: ProposalWords.expectedFill,
                    value: fillFormatted,
                    source: source,
                    observedAtMs: reading.sourceAt ?? reading.observedAt,
                    stale: reading.stale
                )
            )
        }

        if let position = context.position,
           !(perp.isOpenAction == false && p.status == .executed),
           let liqFormatted = try? KitNumber.usd(position.liquidationPrice.value, .halfEven)
        {
            rows.append(
                ProposalVenueRow(
                    id: "liq",
                    label: ProposalWords.liquidationPrice,
                    value: liqFormatted,
                    source: ProposalWords.kitSource(for: position.venue),
                    observedAtMs: nil,
                    stale: false
                )
            )
        }

        var exposureAsset: String?
        var exposureBeforeValue: String?
        var exposureBeforeText: String?
        var exposureBeforePct: String?
        var exposureAfterValue: String?
        var exposureAfterText: String?
        var exposureAfterPct: String?

        let proposalOpen = isOpen(p) || p.status == .draft
        if proposalOpen,
           let line = context.exposureLine,
           let markValue,
           ((try? KitNumber.compare(markValue, "0")) ?? 0) > 0,
           let base
        {
            let before = ExactDecimalMath.divide(line.netUsd.value, by: markValue, places: 4, rounding: .halfEven)
            let lowers = perp.isOpenAction == (perp.side == .short)
            let delta = lowers ? ExactDecimalMath.negate(base) : base
            let after = ExactDecimalMath.add(before, delta)
            let absBefore = ExactDecimalMath.abs(before)
            let absAfter = ExactDecimalMath.abs(after)
            let maxMag = ((try? KitNumber.compare(absBefore, absAfter)) ?? 0) >= 0 ? absBefore : absAfter

            exposureAsset = asset
            exposureBeforeValue = before
            exposureBeforeText = try? KitNumber.tokenAmount(before, symbol: asset, decimals: solDecimals, .halfEven)
            exposureBeforePct = ExactDecimalMath.percentOf(absBefore, whole: maxMag)
            exposureAfterValue = after
            exposureAfterText = try? KitNumber.tokenAmount(after, symbol: asset, decimals: solDecimals, .halfEven)
            exposureAfterPct = ExactDecimalMath.percentOf(absAfter, whole: maxMag)
        }

        return ProposalVenueSummary(
            venue: perp.venue,
            venueName: ProposalWords.venueName(perp.venue),
            isExperimental: perp.venue == .percolator,
            rows: rows,
            exposureAsset: exposureAsset,
            exposureBeforeValue: exposureBeforeValue,
            exposureBeforeText: exposureBeforeText,
            exposureBeforePct: exposureBeforePct,
            exposureAfterValue: exposureAfterValue,
            exposureAfterText: exposureAfterText,
            exposureAfterPct: exposureAfterPct
        )
    }

    public static func approvalRows(
        _ p: ProposalView,
        snapshot: SquadronSnapshot,
        viewer: ProposalViewer
    ) -> [ProposalApprovalRow] {
        let yourTurn = !viewer.isWatchOnly && p.status == .active && !p.stale
        return voters(in: snapshot).map { member in
            let key = member.key.value
            let isYou = !viewer.isWatchOnly && viewer.key == key
            let state: ProposalVoteState
            if p.approved.contains(where: { $0.value == key }) {
                state = .approved
            } else if p.rejected.contains(where: { $0.value == key }) {
                state = .rejected
            } else if isYou && yourTurn {
                state = .you
            } else {
                state = .notYet
            }
            return ProposalApprovalRow(
                id: key,
                key: key,
                label: member.label ?? KitTime.shortKey(key),
                isYou: isYou,
                state: state
            )
        }
    }

    public static func formationInput(
        _ p: ProposalView,
        snapshot: SquadronSnapshot,
        needs: Bool
    ) -> FormationInput {
        FormationInput(
            voters: voters(in: snapshot).count,
            threshold: Int(p.threshold),
            approved: p.approved.count,
            rejected: p.rejected.count,
            yourTurn: needs && p.status == .active,
            isRejected: p.status == .rejected
        )
    }

    public static func dockState(
        _ p: ProposalView,
        snapshot: SquadronSnapshot,
        viewer: ProposalViewer,
        nowMs: Int64
    ) -> ProposalDockState {
        if p.status == .rejected || p.status == .cancelled {
            return .rejected
        }
        if p.status == .executed {
            return isKeeper(p) ? .settlement : .none
        }
        if !isOpen(p) || p.stale {
            return .none
        }
        if !p.read.match {
            return .mismatch
        }
        if viewer.isWatchOnly {
            return .watch
        }
        guard let me = member(in: snapshot, key: viewer.key) else {
            return .none
        }
        if p.status == .active {
            if me.vote && !hasVoted(p, key: me.key.value) {
                if hasUnknownInstruction(p) {
                    return .unknownBlocked(canReject: true, canCancel: false)
                }
                let meets = p.approved.count + 1 >= Int(p.threshold)
                return .vote(
                    flagged: isFlagged(p),
                    approveExecute: snapshot.timeLockSec == 0 && meets && me.execute
                )
            }
            if p.approved.contains(where: { $0.value == me.key.value }) {
                return .waiting(more: max(0, Int(p.threshold) - p.approved.count))
            }
            return .none
        }
        if hasUnknownInstruction(p) {
            return .unknownBlocked(canReject: false, canCancel: me.vote)
        }
        if !isUnlocked(p, nowMs: nowMs) {
            return .locked(executableAtMs: p.executableAt ?? nowMs, canCancel: me.vote)
        }
        if let check = p.executeCheck, check.verdict != .confirmed {
            if check.reason == .priceBandPassed || check.reason == .venueRefusesFill {
                return me.initiate ? .repropose : .execFailed(reason: check.error)
            }
            if check.reason != .locked {
                return .execFailed(reason: check.error)
            }
        }
        return .ready(
            canExecute: me.execute && p.kind == .vault && (p.executeCheck == nil || p.executeCheck?.verdict == .confirmed),
            canCancel: me.vote
        )
    }

    /// Parses raw stored-message instructions via ChainCore's local `StoredMessages` parser.
    public static func rawInstructions(innerMessageB64: String?) -> [ProposalRawInstruction]? {
        guard let b64 = innerMessageB64, let raw = try? ByteCodec.decodeCanonicalBase64(b64) else {
            return nil
        }
        let message: StoredMessage
        if let compact = try? StoredMessages.parse(raw, encoding: .compact) {
            message = compact
        } else if let borsh = try? StoredMessages.parse(raw, encoding: .borsh) {
            message = borsh
        } else {
            return nil
        }

        let statics = message.accountKeys
        let n = statics.count
        var loadedWritable: [(table: String, entry: Int)] = []
        var loadedReadonly: [(table: String, entry: Int)] = []
        for lut in message.addressTableLookups {
            for idx in lut.writableIndexes {
                loadedWritable.append((lut.accountKey, Int(idx)))
            }
            for idx in lut.readonlyIndexes {
                loadedReadonly.append((lut.accountKey, Int(idx)))
            }
        }

        func resolveKey(_ rawIdx: UInt8) -> ProposalRawKey? {
            let i = Int(rawIdx)
            if i < n {
                let isSigner = i < Int(message.numSigners)
                let isWritable = isSigner
                    ? i < Int(message.numWritableSigners)
                    : i < Int(message.numSigners) + Int(message.numWritableNonSigners)
                return .pubkey(statics[i], isSigner: isSigner, isWritable: isWritable)
            }
            let wIdx = i - n
            if wIdx < loadedWritable.count {
                let entry = loadedWritable[wIdx]
                return .lookup(table: entry.table, entry: entry.entry, isWritable: true)
            }
            let rIdx = wIdx - loadedWritable.count
            if rIdx < loadedReadonly.count {
                let entry = loadedReadonly[rIdx]
                return .lookup(table: entry.table, entry: entry.entry, isWritable: false)
            }
            return nil
        }

        var result: [ProposalRawInstruction] = []
        for (idx, ix) in message.instructions.enumerated() {
            guard let programKey = resolveKey(ix.programIdIndex) else { return nil }
            var keys: [ProposalRawKey] = []
            for accountIdx in ix.accountIndexes {
                guard let resolved = resolveKey(accountIdx) else { return nil }
                keys.append(resolved)
            }
            result.append(
                ProposalRawInstruction(
                    id: idx,
                    programId: programKey,
                    keys: keys,
                    dataHex: ByteCodec.hexEncode(Data(ix.data))
                )
            )
        }
        return result
    }

    public static func host(of urlString: String) -> String {
        URL(string: urlString)?.host ?? urlString
    }

    public static func formatSlot(_ slot: Int64) -> String {
        let digits = String(max(0, slot))
        var grouped = ""
        for (i, ch) in digits.enumerated() {
            if i > 0 && (digits.count - i) % 3 == 0 {
                grouped.append(",")
            }
            grouped.append(ch)
        }
        return grouped
    }

    public static func explorerAddressURL(_ address: String) -> URL {
        URL(string: "https://explorer.solana.com/address/\(address)")!
    }
}
