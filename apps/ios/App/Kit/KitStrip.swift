import SwiftUI

/// The formation glyph: one dart per voter, a gate line after the threshold-th dart, and the count
/// beside it ("1 of 2"). Filled ink approved (cleared green once the threshold is met), outlined
/// blue your open vote, outlined pale not yet, filled red rejected.
public struct Formation: View {
    let model: FormationModel
    let freshIndex: Int?
    let large: Bool
    let testId: String?

    /// - Parameter freshIndex: a dart that just filled; it rises `space.2` and fades in.
    public init(_ input: FormationInput, freshIndex: Int? = nil, large: Bool = false, testId: String? = nil) {
        model = KitLogic.formation(input)
        self.freshIndex = freshIndex
        self.large = large
        self.testId = testId
    }

    /// The web kit draws the darts in an 18-unit tall box: the 14-unit dart row and the gate's
    /// overhang above and below. The box is fitted to the signer height.
    static let box = OSSigner.height + 3

    struct Placed {
        let x: CGFloat
        let state: DartState
        let index: Int
    }

    /// Dart positions and gate position in dart units, and the row's width.
    static func layout(_ m: FormationModel) -> (darts: [Placed], gate: CGFloat?, width: CGFloat) {
        var x: CGFloat = 0
        var placed: [Placed] = []
        var gate: CGFloat?
        for (i, state) in m.darts.enumerated() {
            if i == m.gateAfter && i < m.darts.count {
                gate = x + OSSigner.gateGap / 2 - 2
                x += OSSigner.gateGap
            }
            placed.append(Placed(x: x, state: state, index: i))
            x += OSSigner.cell + OSSigner.gap
        }
        if m.gateAfter == m.darts.count && !m.darts.isEmpty {
            gate = x - OSSigner.gap + OSSigner.gateGap / 2
            x += OSSigner.gateGap / 2 + 1
        }
        return (placed, gate, max(0, x - OSSigner.gap))
    }

    public var body: some View {
        let geometry = Formation.layout(model)
        let height = large ? OSSigner.heightLarge : OSSigner.height
        let scale = height / Formation.box
        HStack(spacing: OSSpace.step2) {
            ZStack(alignment: .topLeading) {
                if let gate = geometry.gate {
                    Path { p in
                        p.move(to: CGPoint(x: (gate + 1) * scale, y: 0.5 * scale))
                        p.addLine(to: CGPoint(x: (gate + 1) * scale, y: 17.5 * scale))
                    }
                    .stroke(OSColor.Signer.gate, lineWidth: OSStroke.gate)
                }
                ForEach(geometry.darts, id: \.index) { dart in
                    FormationDart(state: dart.state, met: model.met, scale: scale, fresh: dart.index == freshIndex && dart.state == .approved)
                        .offset(x: (dart.x + 1) * scale, y: 2 * scale)
                }
            }
            .frame(width: (geometry.width + 2) * scale, height: height, alignment: .topLeading)
            (Text(model.countStrong).foregroundColor(OSColor.Text.primary).fontWeight(.semibold)
                + Text(model.countRest).foregroundColor(OSColor.Text.secondary))
                .kitText(OSType.monoSmall, numeric: true)
                .lineLimit(1)
                .fixedSize()
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(model.accessible)
        .kitTestId(testId)
    }
}

private struct FormationDart: View {
    let state: DartState
    let met: Bool
    let scale: CGFloat
    let fresh: Bool
    @State private var shown = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private static let dart = KitPathData.path(OSSigner.dart)

    var body: some View {
        let path = FormationDart.dart.applying(CGAffineTransform(scaleX: scale, y: scale))
        Group {
            switch state {
            case .approved:
                path.fill(met ? OSColor.Signer.cleared : OSColor.Signer.signed)
            case .rejected:
                path.fill(OSColor.Signer.rejected)
            case .yours:
                path.stroke(OSColor.Signer.yourSlot, style: StrokeStyle(lineWidth: OSStroke.signerYourSlot, lineJoin: .round))
            case .pending:
                path.stroke(OSColor.Signer.open, style: StrokeStyle(lineWidth: OSStroke.signerOpen, lineJoin: .round))
            }
        }
        .frame(width: OSSigner.cell * scale, height: Formation.box * scale, alignment: .topLeading)
        .opacity(fresh && !shown ? 0 : 1)
        .offset(y: fresh && !shown && !reduceMotion ? OSSpace.step2 : 0)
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
        case .you: return OSColor.You.base
        case .flagged: return OSColor.Verdict.stop
        case .ready, .executed: return OSColor.Verdict.pass
        case .waiting: return OSColor.Line.strong
        case .rejected: return OSColor.Text.muted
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

/// A proposal row read top to bottom: a coloured leading edge by state, then index, kind, vault,
/// agent and age on one row (apart by `space.2`, never a dot), the title on at most 2 lines, and a
/// foot with the amount, the end (formation, countdown or final status) and up to 3 checks.
/// Finished strips lose their fill and shadow.
public struct FlightStrip<End: View>: View {
    let state: StripState
    let index: String
    let kind: String
    let vault: String?
    let agent: String?
    let age: String?
    let title: String
    let amount: String?
    let checks: [StripCheck]
    let end: End
    let testId: String?

    public init(state: StripState, index: String, kind: String, vault: String? = nil, agent: String? = nil, age: String? = nil, title: String, amount: String? = nil, checks: [StripCheck] = [], testId: String? = nil, @ViewBuilder end: () -> End) {
        self.state = state
        self.index = index
        self.kind = kind
        self.vault = vault
        self.agent = agent
        self.age = age
        self.title = title
        self.amount = amount
        self.checks = Array(checks.prefix(3))
        self.end = end()
        self.testId = testId
    }

    private var hasFoot: Bool { amount != nil || !checks.isEmpty || End.self != EmptyView.self }

    public var body: some View {
        let shape = RoundedRectangle(cornerRadius: OSRadius.sm, style: .continuous)
        HStack(alignment: .top, spacing: 0) {
            StripEdge(color: state.edge, dashed: state.finished)
                .frame(width: OSLayout.stripEdge)
            VStack(alignment: .leading, spacing: 0) {
                top
                Text(KitNumber.keepUnits(title))
                    .kitText(OSType.heading, numeric: true)
                    .foregroundColor(state.finished ? OSColor.Text.secondary : OSColor.Text.primary)
                    .lineLimit(2)
                    .multilineTextAlignment(.leading)
                    .fixedSize(horizontal: false, vertical: true)
                    .padding(.top, OSSpace.step2)
                if hasFoot { foot }
            }
            .padding(.vertical, OSSpace.step3)
            .padding(.horizontal, OSSpace.step3)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .background(shape.fill(state.finished ? Color.clear : OSColor.Surface.raised))
        .clipShape(shape)
        .overlay(shape.strokeBorder(OSColor.Line.subtle, lineWidth: OSStroke.hairline))
        .modifier(StripShadow(on: !state.finished))
        .accessibilityElement(children: .combine)
        .kitTestId(testId)
    }

    private var top: some View {
        HStack(spacing: OSSpace.step2) {
            Text(index)
                .kitText(OSType.callsign, numeric: true)
                .foregroundColor(OSColor.Text.primary)
            Text(kind)
                .kitText(OSType.placard)
                .foregroundColor(OSColor.Text.secondary)
                .lineLimit(1)
            if let vault {
                Text(vault)
                    .kitText(OSType.placard)
                    .foregroundColor(OSColor.Text.secondary)
                    .lineLimit(1)
            }
            if let agent {
                HStack(spacing: OSSpace.step1) {
                    KitGlyphView(.dartOpen, size: OSType.caption.size)
                    Text(agent).kitText(OSType.caption).lineLimit(1)
                }
                .foregroundColor(OSColor.Machine.base)
                .accessibilityElement(children: .ignore)
                .accessibilityLabel("Agent \(agent)")
            }
            Spacer(minLength: OSSpace.step2)
            if let age {
                Text(age)
                    .kitText(OSType.monoSmall, numeric: true)
                    .foregroundColor(OSColor.Text.muted)
                    .lineLimit(1)
                    .fixedSize()
            }
        }
    }

    /// Phones are always narrow (the web's under-440 rule): amount and end on one row, checks under.
    private var foot: some View {
        VStack(alignment: .leading, spacing: OSSpace.step2) {
            HStack(spacing: OSSpace.step3) {
                if let amount {
                    Text(amount)
                        .kitText(OSType.label, numeric: true)
                        .foregroundColor(OSColor.Text.primary)
                        .lineLimit(1)
                        .fixedSize()
                }
                Spacer(minLength: 0)
                end
            }
            if !checks.isEmpty {
                KitFlow(spacing: OSSpace.step3, rowSpacing: OSSpace.step1) {
                    ForEach(checks, id: \.self) { CheckChip($0.text, tone: $0.tone) }
                }
            }
        }
        .padding(.top, OSSpace.step2)
        .overlay(alignment: .top) {
            Line()
                .stroke(OSColor.Line.subtle, style: StrokeStyle(lineWidth: OSStroke.hairline, dash: [OSSpace.step1, OSSpace.step1 / 2]))
                .frame(height: OSStroke.hairline)
        }
        .padding(.top, OSSpace.step3)
    }
}

public extension FlightStrip where End == EmptyView {
    init(state: StripState, index: String, kind: String, vault: String? = nil, agent: String? = nil, age: String? = nil, title: String, amount: String? = nil, checks: [StripCheck] = [], testId: String? = nil) {
        self.init(state: state, index: index, kind: kind, vault: vault, agent: agent, age: age, title: title, amount: amount, checks: checks, testId: testId) { EmptyView() }
    }
}

private struct StripShadow: ViewModifier {
    let on: Bool

    func body(content: Content) -> some View {
        if on {
            content.kitElevation(OSElevation.card, radius: OSRadius.sm)
        } else {
            content
        }
    }
}

/// The leading edge: solid, or dashed for finished strips.
private struct StripEdge: View {
    let color: Color
    let dashed: Bool

    var body: some View {
        if dashed {
            GeometryReader { geo in
                Path { p in
                    p.move(to: CGPoint(x: geo.size.width / 2, y: 0))
                    p.addLine(to: CGPoint(x: geo.size.width / 2, y: geo.size.height))
                }
                .stroke(color, style: StrokeStyle(lineWidth: geo.size.width, dash: [OSSpace.step1, OSSpace.step1 - 1]))
            }
        } else {
            color
        }
    }
}

/// A horizontal line across the full width.
private struct Line: Shape {
    func path(in rect: CGRect) -> Path {
        var p = Path()
        p.move(to: CGPoint(x: rect.minX, y: rect.midY))
        p.addLine(to: CGPoint(x: rect.maxX, y: rect.midY))
        return p
    }
}
