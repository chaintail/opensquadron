import SwiftUI

public enum TagTone: Sendable {
    case pass, review, stop, machine, you, ink, muted

    /// The glyph a verdict tag carries so colour is never the only signal.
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
        case .pass: return .green
        case .review: return .orange
        case .stop: return .red
        case .machine: return .secondary
        case .you: return .accentColor
        case .ink: return .primary
        case .muted: return .secondary
        }
    }

    var wash: Color {
        switch self {
        case .pass: return Color.green.opacity(0.14)
        case .review: return Color.orange.opacity(0.14)
        case .stop: return Color.red.opacity(0.14)
        case .machine: return Color(.tertiarySystemFill)
        case .you: return Color.accentColor.opacity(0.14)
        case .ink: return Color(.secondarySystemFill)
        case .muted: return Color(.tertiarySystemFill)
        }
    }
}

/// Tags with fixed product text.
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

/// A compact semantic status pill with an SF Symbol where the tone carries a verdict.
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
        HStack(spacing: 4) {
            if let glyph {
                Image(systemName: glyph.systemName)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(tone.ink)
            }
            Text(text)
                .kitText(OSType.tag)
                .foregroundStyle(tone == .muted || tone == .machine ? Color.secondary : Color.primary)
                .lineLimit(1)
                .fixedSize()
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 4)
        .background(tone.wash, in: Capsule())
        .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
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
        HStack(spacing: 8) {
            KitTag(.requestSimulated)
            KitTag(.fillByKeeper)
        }
    }
}

public enum CheckTone: Sendable {
    case pass, review, stop, none
}

/// A semantic SF Symbol and short label for the foot of a proposal strip.
public struct CheckChip: View {
    let tone: CheckTone
    let text: String

    public init(_ text: String, tone: CheckTone = .pass) {
        self.tone = tone
        self.text = text
    }

    private var color: Color {
        switch tone {
        case .pass: return .green
        case .review: return .orange
        case .stop: return .red
        case .none: return .secondary
        }
    }

    private var symbol: String {
        switch tone {
        case .pass: return "checkmark.circle.fill"
        case .review: return "exclamationmark.triangle.fill"
        case .stop: return "xmark.octagon.fill"
        case .none: return "circle"
        }
    }

    public var body: some View {
        HStack(spacing: 4) {
            Image(systemName: symbol)
                .font(.caption)
                .foregroundStyle(color)
            Text(KitNumber.keepUnits(text))
                .font(.caption.monospacedDigit())
                .foregroundStyle(tone == .pass || tone == .none ? Color.secondary : Color.primary)
                .lineLimit(1)
                .fixedSize()
        }
        .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
        .accessibilityElement(children: .combine)
    }
}

/// Provider ids of `Source` in the contracts and the names shown for them.
public enum KitSource: String, CaseIterable, Sendable {
    case chain, coingecko, cmc, pyth, jupiter, dexscreener, percolator, phoenix

    public var name: String {
        switch self {
        case .chain: return "Chain"
        case .coingecko: return "CoinGecko"
        case .cmc: return "CoinMarketCap"
        case .pyth: return "Pyth"
        case .jupiter: return "Jupiter"
        case .dexscreener: return "DexScreener"
        case .percolator: return "Percolator"
        case .phoenix: return "Phoenix"
        }
    }
}

struct KitChipShell<Content: View>: View {
    let ink: Color
    let wash: Color
    let content: Content

    init(ink: Color, wash: Color, @ViewBuilder content: () -> Content) {
        self.ink = ink
        self.wash = wash
        self.content = content()
    }

    var body: some View {
        HStack(spacing: 4) { content }
            .font(.caption.weight(.medium).monospacedDigit())
            .lineLimit(1)
            .fixedSize()
            .foregroundStyle(ink)
            .padding(.horizontal, 8)
            .padding(.vertical, 4)
            .background(wash, in: Capsule())
            .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
    }
}

/// Provider and age, "Pyth 4 s". Past the reading's freshness limit, or when marked stale, turns
/// orange with a warning symbol and adds "old": "Pyth 2 min old".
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
        KitChipShell(ink: old ? .primary : .secondary, wash: old ? Color.orange.opacity(0.14) : Color(.tertiarySystemFill)) {
            if old {
                Image(systemName: "exclamationmark.triangle")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.orange)
            }
            Text(text)
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(text)
        .kitTestId(testId)
    }
}

/// Ticks on the whole seconds of the time left so every countdown on screen updates together.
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

/// "Unlocks in 0:42", then "Ready to execute". Digits are tabular so width stays fixed.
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
            KitChipShell(ink: .primary, wash: Color.green.opacity(0.14)) {
                Image(systemName: "checkmark.circle.fill")
                    .foregroundStyle(.green)
                Text("Ready to execute")
            }
        } else {
            let text = "Unlocks in\(KitNumber.nbsp)\(KitTime.countdown(ms: left))"
            KitChipShell(ink: .primary, wash: Color.accentColor.opacity(0.14)) {
                Image(systemName: "clock")
                    .foregroundStyle(Color.accentColor)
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

/// Settlement of a keeper request. Green is used for "Filled" only.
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

/// A capsule filter button inside a 44 pt touch target using stock `.borderedProminent` / `.bordered`.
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
        styledButton
            .buttonBorderShape(.capsule)
            .controlSize(.small)
            .frame(minHeight: 44)
            .accessibilityAddTraits(pressed ? .isSelected : [])
            .kitTestId(testId)
    }

    @ViewBuilder
    private var styledButton: some View {
        if pressed {
            Button(action: action, label: chipLabel)
                .buttonStyle(.borderedProminent)
        } else {
            Button(action: action, label: chipLabel)
                .buttonStyle(.bordered)
        }
    }

    private func chipLabel() -> some View {
        HStack(spacing: 4) {
            Text(title)
            if let count {
                Text("\(count)")
                    .monospacedDigit()
                    .opacity(pressed ? 0.85 : 0.7)
            }
        }
        .font(.subheadline.weight(.medium))
        .lineLimit(1)
        .fixedSize()
    }
}
