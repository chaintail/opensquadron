import SwiftUI

/// Approval progress pips: one per voter, a threshold gate bar after the threshold-th slot, and
/// the count beside it ("1 of 2"). Uses system semantic colours only.
public struct Formation: View {
    let model: FormationModel
    let freshIndex: Int?
    let large: Bool
    let testId: String?

    /// Layout constants in formation units (also inspected by unit tests).
    static let cell: CGFloat = 12
    static let gap: CGFloat = 3
    static let gateGap: CGFloat = 7
    static let height: CGFloat = 13
    static let heightLarge: CGFloat = 26
    static let box: CGFloat = height + 3

    /// - Parameter freshIndex: a slot that just filled; it rises slightly and fades in.
    public init(_ input: FormationInput, freshIndex: Int? = nil, large: Bool = false, testId: String? = nil) {
        model = KitLogic.formation(input)
        self.freshIndex = freshIndex
        self.large = large
        self.testId = testId
    }

    struct Placed {
        let x: CGFloat
        let state: DartState
        let index: Int
    }

    /// Slot positions and threshold gate position in formation units, plus the row's width.
    static func layout(_ m: FormationModel) -> (darts: [Placed], gate: CGFloat?, width: CGFloat) {
        var x: CGFloat = 0
        var placed: [Placed] = []
        var gate: CGFloat?
        for (i, state) in m.darts.enumerated() {
            if i == m.gateAfter && i < m.darts.count {
                gate = x + Formation.gateGap / 2 - 2
                x += Formation.gateGap
            }
            placed.append(Placed(x: x, state: state, index: i))
            x += Formation.cell + Formation.gap
        }
        if m.gateAfter == m.darts.count && !m.darts.isEmpty {
            gate = x - Formation.gap + Formation.gateGap / 2
            x += Formation.gateGap / 2 + 1
        }
        return (placed, gate, max(0, x - Formation.gap))
    }

    public var body: some View {
        let geometry = Formation.layout(model)
        let height = large ? Formation.heightLarge : Formation.height
        let scale = height / Formation.box
        HStack(spacing: 8) {
            ZStack(alignment: .topLeading) {
                if let gate = geometry.gate {
                    Path { p in
                        p.move(to: CGPoint(x: (gate + 1) * scale, y: 1 * scale))
                        p.addLine(to: CGPoint(x: (gate + 1) * scale, y: (Formation.box - 1) * scale))
                    }
                    .stroke(Color(.separator), lineWidth: 1)
                }
                ForEach(geometry.darts, id: \.index) { dart in
                    FormationPip(state: dart.state, met: model.met, diameter: Formation.cell * scale, fresh: dart.index == freshIndex && dart.state == .approved)
                        .offset(x: (dart.x + 1) * scale, y: (Formation.box - Formation.cell) / 2 * scale)
                }
            }
            .frame(width: (geometry.width + 2) * scale, height: height, alignment: .topLeading)
            (Text(model.countStrong).foregroundColor(.primary).fontWeight(.semibold)
                + Text(model.countRest).foregroundColor(.secondary))
                .font(.caption.monospacedDigit())
                .lineLimit(1)
                .fixedSize()
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(model.accessible)
        .kitTestId(testId)
    }
}

private struct FormationPip: View {
    let state: DartState
    let met: Bool
    let diameter: CGFloat
    let fresh: Bool
    @State private var shown = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        Group {
            switch state {
            case .approved:
                Circle().fill(met ? Color.green : Color.accentColor)
            case .rejected:
                Circle().fill(Color.red)
            case .yours:
                Circle().strokeBorder(Color.accentColor, lineWidth: 1.5)
            case .pending:
                Circle().strokeBorder(Color(.tertiaryLabel), lineWidth: 1.5)
            }
        }
        .frame(width: diameter, height: diameter)
        .opacity(fresh && !shown ? 0 : 1)
        .offset(y: fresh && !shown && !reduceMotion ? 4 : 0)
        .onAppear {
            guard fresh else { return }
            withAnimation(KitMotion.normal) { shown = true }
        }
    }
}

public enum StripState: Sendable {
    /// Needs your vote.
    case you
    case flagged
    /// Approved and ready to run.
    case ready
    /// Waiting on others.
    case waiting
    case executed
    /// Rejected or cancelled.
    case rejected

    var edge: Color {
        switch self {
        case .you: return .accentColor
        case .flagged: return .red
        case .ready, .executed: return .green
        case .waiting: return Color(.tertiaryLabel)
        case .rejected: return .secondary
        }
    }

    var finished: Bool { self == .executed || self == .rejected }
}

/// One check in the foot of a strip.
public struct StripCheck: Hashable, Sendable {
    public let text: String
    public let tone: CheckTone

    public init(_ text: String, tone: CheckTone = .pass) {
        self.text = text
        self.tone = tone
    }
}

/// A proposal row formatted for stock iOS inset grouped lists: a thin semantic leading bar,
/// metadata separated by space, a headline, and an optional amount, indicator and check row.
/// A payment may need more than two lines at accessibility sizes.
public struct FlightStrip<End: View>: View {
    let state: StripState
    let index: String
    let kind: String
    let vault: String?
    let agent: String?
    let proposeOnly: Bool
    let age: String?
    let title: String
    let amount: String?
    let checks: [StripCheck]
    let end: End
    let testId: String?

    public init(state: StripState, index: String, kind: String, vault: String? = nil, agent: String? = nil, proposeOnly: Bool = false, age: String? = nil, title: String, amount: String? = nil, checks: [StripCheck] = [], testId: String? = nil, @ViewBuilder end: () -> End) {
        self.state = state
        self.index = index
        self.kind = kind
        self.vault = vault
        self.agent = agent
        self.proposeOnly = proposeOnly
        self.age = age
        self.title = title
        self.amount = amount
        self.checks = Array(checks.prefix(3))
        self.end = end()
        self.testId = testId
    }

    private var hasFoot: Bool { amount != nil || !checks.isEmpty || End.self != EmptyView.self }

    public var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            top
            if proposeOnly {
                Label("Creator · Propose only", systemImage: "key")
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Text(KitNumber.keepUnits(title))
                .font(.headline.monospacedDigit())
                .foregroundStyle(state.finished ? .secondary : .primary)
                .lineLimit(amount == nil ? 2 : nil)
                .multilineTextAlignment(.leading)
                .fixedSize(horizontal: false, vertical: true)
            if hasFoot { foot }
        }
        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
        .padding(.leading, 12)
        .overlay(alignment: .leading) {
            Capsule()
                .fill(state.edge)
                .opacity(state.finished ? 0.45 : 1)
                .frame(width: 3)
        }
        .padding(.vertical, 4)
        .accessibilityElement(children: .combine)
        .kitTestId(testId)
    }

    private var top: some View {
        HStack(spacing: 8) {
            Text(index)
                .font(.footnote.weight(.semibold).monospacedDigit())
                .foregroundStyle(.primary)
            Text(kind)
                .font(.footnote)
                .foregroundStyle(.secondary)
                .lineLimit(1)
            if let vault {
                Text(vault)
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }
            if let agent {
                HStack(spacing: 3) {
                    Image(systemName: "cpu")
                        .font(.caption)
                    Text(agent)
                        .font(.caption)
                        .lineLimit(1)
                }
                .foregroundStyle(.secondary)
                .accessibilityElement(children: .ignore)
                .accessibilityLabel("Agent \(agent)")
            }
            Spacer(minLength: 8)
            if let age {
                Text(age)
                    .font(.footnote.monospacedDigit())
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                    .fixedSize()
            }
        }
    }

    private var foot: some View {
        VStack(alignment: .leading, spacing: 6) {
            if let amount {
                // Measure both labels at full size. If either doesn't fit, give
                // the entire width to the exact figure and move status below it.
                let figure = Text(verbatim: amount)
                    .font(.subheadline.weight(.semibold).monospacedDigit())
                    .foregroundStyle(.primary)
                    .lineLimit(nil)
                    .multilineTextAlignment(.leading)
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: 12) {
                        figure.fixedSize()
                        Spacer(minLength: 0)
                        end.fixedSize()
                    }
                    VStack(alignment: .leading, spacing: 6) {
                        figure.fixedSize(horizontal: false, vertical: true)
                        end.frame(maxWidth: .infinity, alignment: .trailing)
                    }
                }
            } else {
                end.frame(maxWidth: .infinity, alignment: .trailing)
            }
            if !checks.isEmpty {
                KitFlow(spacing: 10, rowSpacing: 4) {
                    ForEach(checks, id: \.self) { CheckChip($0.text, tone: $0.tone) }
                }
            }
        }
        .padding(.top, 2)
    }
}

public extension FlightStrip where End == EmptyView {
    init(state: StripState, index: String, kind: String, vault: String? = nil, agent: String? = nil, proposeOnly: Bool = false, age: String? = nil, title: String, amount: String? = nil, checks: [StripCheck] = [], testId: String? = nil) {
        self.init(state: state, index: index, kind: kind, vault: vault, agent: agent, proposeOnly: proposeOnly, age: age, title: title, amount: amount, checks: checks, testId: testId) { EmptyView() }
    }
}
