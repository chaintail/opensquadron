import SwiftUI

public enum TagTone: Sendable {
    case pass, review, stop, machine, you, ink, muted

    /// The glyph a verdict tag carries, so colour is never the only signal.
    var glyph: KitGlyph? {
        switch self {
        case .pass: return .check
        case .review: return .bang
        case .stop: return .x
        default: return nil
        }
    }

    var ink: Color {
        switch self {
        case .pass: return OSColor.Verdict.pass
        case .review: return OSColor.Verdict.review
        case .stop: return OSColor.Verdict.stop
        case .machine: return OSColor.Machine.base
        case .you: return OSColor.You.base
        case .ink: return OSColor.Text.primary
        case .muted: return OSColor.Text.muted
        }
    }

    var wash: Color? {
        switch self {
        case .pass: return OSColor.Verdict.passWash
        case .review: return OSColor.Verdict.reviewWash
        case .stop: return OSColor.Verdict.stopWash
        case .machine: return OSColor.Machine.wash
        case .you: return OSColor.You.wash
        case .ink, .muted: return nil
        }
    }

    var outline: Color? {
        switch self {
        case .ink: return OSColor.Text.primary
        case .muted: return OSColor.Line.strong
        default: return nil
        }
    }
}

/// Tags with fixed text (docs/design/screens/cut1/README.md, "Tags and chips").
public enum KitTagId: CaseIterable, Sendable {
    case onChain, policy, simulatedAsVault, notSimulated, contradicted, requestSimulated, fillByKeeper
    case executeCheckPassed, executeCheckFailed, experimental, stale, agent

    public var text: String {
        switch self {
        case .onChain: return "On-chain"
        case .policy: return "Policy"
        case .simulatedAsVault: return "Simulated as vault"
        case .notSimulated: return "Not simulated"
        case .contradicted: return "Contradicted"
        case .requestSimulated: return "Request simulated"
        case .fillByKeeper: return "Fill by keeper"
        case .executeCheckPassed: return "Execute check passed"
        case .executeCheckFailed: return "Execute check failed"
        case .experimental: return "Experimental"
        case .stale: return "Stale"
        case .agent: return "Agent"
        }
    }

    public var tone: TagTone {
        switch self {
        case .onChain, .fillByKeeper: return .ink
        case .policy, .agent: return .machine
        case .simulatedAsVault, .requestSimulated, .executeCheckPassed: return .pass
        case .notSimulated, .experimental: return .review
        case .contradicted, .executeCheckFailed: return .stop
        case .stale: return .muted
        }
    }
}

/// A tag: 20 pt pill (`layout.tagHeight`), its word in `type.tag`, a verdict glyph where it has one.
public struct ToneTag: View {
    let tone: TagTone
    let text: String
    let glyph: KitGlyph?
    let testId: String?

    /// `glyph` replaces the tone's own glyph; pass `showGlyph: false` for none.
    public init(_ text: String, tone: TagTone, glyph: KitGlyph? = nil, showGlyph: Bool = true, testId: String? = nil) {
        self.tone = tone
        self.text = text
        self.glyph = showGlyph ? (glyph ?? tone.glyph) : nil
        self.testId = testId
    }

    public var body: some View {
        HStack(spacing: OSSpace.step1) {
            if let glyph { KitGlyphView(glyph, size: OSType.tag.size) }
            Text(text)
                .kitText(OSType.tag)
                .lineLimit(1)
                .fixedSize()
        }
        .foregroundColor(tone.ink)
        .padding(.horizontal, OSSpace.step2)
        .frame(height: OSLayout.tagHeight)
        .background(Capsule().fill(tone.wash ?? Color.clear))
        .overlay(Capsule().strokeBorder(tone.outline ?? Color.clear, lineWidth: OSStroke.hairline))
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(text)
        .kitTestId(testId)
    }
}

/// A fixed tag by id.
public struct KitTag: View {
    let id: KitTagId
    let testId: String?

    public init(_ id: KitTagId, testId: String? = nil) {
        self.id = id
        self.testId = testId
    }

    public var body: some View {
        ToneTag(id.text, tone: id.tone, testId: testId)
    }
}

/// The keeper pair, side by side: "Request simulated" then "Fill by keeper". No separator dot.
public struct KeeperTags: View {
    public init() {}

    public var body: some View {
        HStack(spacing: OSSpace.step2) {
            KitTag(.requestSimulated)
            KitTag(.fillByKeeper)
        }
    }
}

public enum CheckTone: Sendable {
    case pass, review, stop, none
}

/// A mark and a short word, for the foot of a flight strip ("Known address", "Price −0.4%").
/// The mark's shape carries the tone: circle passed, square review, diamond stop, ring none.
public struct CheckChip: View {
    let tone: CheckTone
    let text: String

    public init(_ text: String, tone: CheckTone = .pass) {
        self.tone = tone
        self.text = text
    }

    private var color: Color {
        switch tone {
        case .pass: return OSColor.Verdict.pass
        case .review: return OSColor.Verdict.review
        case .stop: return OSColor.Verdict.stop
        case .none: return OSColor.Text.muted
        }
    }

    public var body: some View {
        let side = OSSpace.step2
        HStack(spacing: OSSpace.step1) {
            Group {
                switch tone {
                case .pass:
                    Circle().fill(color)
                case .review:
                    RoundedRectangle(cornerRadius: OSStroke.hairline).fill(color)
                case .stop:
                    RoundedRectangle(cornerRadius: OSStroke.hairline).fill(color)
                        .rotationEffect(.degrees(45))
                        .scaleEffect(0.8)
                case .none:
                    Circle().strokeBorder(color, lineWidth: OSStroke.gate)
                }
            }
            .frame(width: side, height: side)
            Text(KitNumber.keepUnits(text))
                .kitText(OSType.monoSmall, numeric: true)
                .foregroundColor(tone == .pass || tone == .none ? OSColor.Text.secondary : color)
                .lineLimit(1)
                .fixedSize()
        }
        .accessibilityElement(children: .combine)
    }
}

/// Provider ids of `Source` in the contracts and the names shown for them.
public enum KitSource: String, CaseIterable, Sendable {
    case chain, coingecko, cmc, pyth, jupiter, percolator, phoenix

    public var name: String {
        switch self {
        case .chain: return "Chain"
        case .coingecko: return "CoinGecko"
        case .cmc: return "CoinMarketCap"
        case .pyth: return "Pyth"
        case .jupiter: return "Jupiter"
        case .percolator: return "Percolator"
        case .phoenix: return "Phoenix"
        }
    }
}

/// An outlined mono chip, `layout.tagHeight` tall.
struct KitChipShell<Content: View>: View {
    let ink: Color
    let outline: Color
    let wash: Color?
    let content: Content

    init(ink: Color, outline: Color, wash: Color? = nil, @ViewBuilder content: () -> Content) {
        self.ink = ink
        self.outline = outline
        self.wash = wash
        self.content = content()
    }

    var body: some View {
        HStack(spacing: OSSpace.step1) { content }
            .kitText(OSType.monoSmall, numeric: true)
            .lineLimit(1)
            .fixedSize()
            .foregroundColor(ink)
            .padding(.horizontal, OSSpace.step2)
            .frame(height: OSLayout.tagHeight)
            .background(Capsule().fill(wash ?? Color.clear))
            .overlay(Capsule().strokeBorder(outline, lineWidth: OSStroke.hairline))
    }
}

/// Provider and age, "Pyth 4 s". Past the reading's freshness limit, or when the reading is marked
/// stale, it turns the review colour and adds "old": "Pyth 2 min old".
public struct SourceChip: View {
    let source: KitSource
    let ageMs: Int64
    let old: Bool
    let testId: String?

    /// - Parameters:
    ///   - observedAt: the reading's `sourceAt`, or `observedAt` when the source gives no time.
    public init(_ source: KitSource, observedAt: Int64, now: Int64, freshMs: Int64, stale: Bool = false, testId: String? = nil) {
        self.source = source
        ageMs = max(0, now - observedAt)
        old = stale || ageMs > freshMs
        self.testId = testId
    }

    public var body: some View {
        let nbsp = KitNumber.nbsp
        let text = "\(source.name)\(nbsp)\(KitTime.age(ms: ageMs))\(old ? "\(nbsp)old" : "")"
        KitChipShell(ink: old ? OSColor.Verdict.review : OSColor.Text.muted, outline: old ? OSColor.Verdict.review : OSColor.Line.subtle) {
            if old { KitGlyphView(.bang, size: OSType.monoSmall.size) }
            Text(text)
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(text)
        .kitTestId(testId)
    }
}

/// Ticks on the whole seconds of the time left, so every countdown on screen changes together.
struct CountdownSchedule: TimelineSchedule {
    let target: Date

    func entries(from startDate: Date, mode: TimelineScheduleMode) -> AnyIterator<Date> {
        let remaining = target.timeIntervalSince(startDate)
        var first = true
        var k = remaining > 0 ? Int(remaining.rounded(.up)) - 1 : -1
        return AnyIterator {
            if first {
                first = false
                return startDate
            }
            guard k >= 0 else { return nil }
            defer { k -= 1 }
            return target.addingTimeInterval(-Double(k))
        }
    }
}

/// "Unlocks in 0:42", then "Ready to execute". Digits are tabular so the chip never changes width.
public struct CountdownChip: View {
    let executableAt: Int64
    let now: Int64?
    let testId: String?

    /// Pass `now` for a still frame; without it the chip ticks.
    public init(executableAt: Int64, now: Int64? = nil, testId: String? = nil) {
        self.executableAt = executableAt
        self.now = now
        self.testId = testId
    }

    public var body: some View {
        Group {
            if let now {
                face(now: now)
            } else {
                TimelineView(CountdownSchedule(target: Date(timeIntervalSince1970: TimeInterval(executableAt) / 1000))) { context in
                    face(now: KitTime.unixMs(context.date))
                }
            }
        }
        .kitTestId(testId)
    }

    @ViewBuilder
    private func face(now: Int64) -> some View {
        let left = executableAt - now
        if left <= 0 {
            KitChipShell(ink: OSColor.Verdict.pass, outline: Color.clear, wash: OSColor.Verdict.passWash) {
                KitGlyphView(.check, size: OSType.monoSmall.size)
                Text("Ready to execute")
            }
        } else {
            let text = "Unlocks in\(KitNumber.nbsp)\(KitTime.countdown(ms: left))"
            KitChipShell(ink: OSColor.You.base, outline: OSColor.You.base) {
                KitGlyphView(.clock, size: OSType.monoSmall.size)
                Text(text)
            }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(text)
            .accessibilityAddTraits(.updatesFrequently)
        }
    }
}

/// `Settlement.state` of a keeper request.
public enum KitSettlementState: String, CaseIterable, Sendable {
    case pending, filled, refundPending, refunded, failed
}

/// Settlement of a keeper request. The pass colour is for "Filled" only.
public struct SettlementChip: View {
    let state: KitSettlementState
    let testId: String?

    public init(_ state: KitSettlementState, testId: String? = nil) {
        self.state = state
        self.testId = testId
    }

    public var body: some View {
        switch state {
        case .pending: ToneTag("Waiting for keeper", tone: .muted, glyph: .clock, testId: testId)
        case .filled: ToneTag("Filled", tone: .pass, testId: testId)
        case .refundPending: ToneTag("Refund pending", tone: .review, testId: testId)
        case .refunded: ToneTag("Refunded", tone: .muted, testId: testId)
        case .failed: ToneTag("Failed", tone: .stop, testId: testId)
        }
    }
}

/// A filter chip, `layout.chipHeight` tall; the pressed state is ink.
public struct FilterChip: View {
    let title: String
    let pressed: Bool
    let count: Int?
    let testId: String?
    let action: () -> Void

    public init(_ title: String, pressed: Bool, count: Int? = nil, testId: String? = nil, action: @escaping () -> Void) {
        self.title = title
        self.pressed = pressed
        self.count = count
        self.testId = testId
        self.action = action
    }

    public var body: some View {
        Button(action: action) {
            HStack(spacing: OSSpace.step1) {
                Text(title).kitText(OSType.buttonSmall)
                if let count { Text("\(count)").kitText(OSType.monoSmall, numeric: true) }
            }
            .lineLimit(1)
            .fixedSize()
            .foregroundColor(pressed ? OSColor.Text.inverse : OSColor.Text.secondary)
            .padding(.horizontal, OSSpace.step3)
            .frame(height: OSLayout.chipHeight)
            .background(Capsule().fill(pressed ? OSColor.Text.primary : OSColor.Surface.raised))
            .overlay(Capsule().strokeBorder(pressed ? OSColor.Text.primary : OSColor.Line.strong, lineWidth: OSStroke.hairline))
            .padding(.vertical, (OSLayout.touchTargetIos - OSLayout.chipHeight) / 2)
            .contentShape(Rectangle())
        }
        .buttonStyle(KitPressStyle())
        .accessibilityAddTraits(pressed ? .isSelected : [])
        .kitTestId(testId)
    }
}
