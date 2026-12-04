import SwiftUI

/// Print patterns, so colour is never the only signal in a bar or a legend.
public enum KitPattern: CaseIterable, Sendable {
    case solid, hatch, cross, dots, lines, open
}

/// Fills its frame with a pattern in the foreground colour, outlined except when solid.
struct PatternFill: View {
    let pattern: KitPattern
    let color: Color
    /// Pattern geometry from the web kit (`.os-p-*`): line widths and pitch in points.
    private static let pitch: CGFloat = 5
    private static let outline: CGFloat = OSStroke.gate

    var body: some View {
        Canvas { ctx, size in
            let rect = CGRect(origin: .zero, size: size)
            let shading = GraphicsContext.Shading.color(color)
            func diagonals(_ rising: Bool, width: CGFloat) {
                var p = Path()
                var x = -size.height
                while x < size.width + size.height {
                    if rising {
                        p.move(to: CGPoint(x: x, y: size.height))
                        p.addLine(to: CGPoint(x: x + size.height, y: 0))
                    } else {
                        p.move(to: CGPoint(x: x, y: 0))
                        p.addLine(to: CGPoint(x: x + size.height, y: size.height))
                    }
                    x += PatternFill.pitch
                }
                ctx.stroke(p, with: shading, lineWidth: width)
            }
            ctx.clip(to: Path(rect))
            switch pattern {
            case .solid:
                ctx.fill(Path(rect), with: shading)
            case .hatch:
                diagonals(true, width: OSStroke.icon)
            case .cross:
                diagonals(true, width: OSStroke.hairline)
                diagonals(false, width: OSStroke.hairline)
            case .dots:
                var p = Path()
                var y = PatternFill.pitch / 2
                while y < size.height {
                    var x = PatternFill.pitch / 2
                    while x < size.width {
                        p.addEllipse(in: CGRect(x: x - 1, y: y - 1, width: 2, height: 2))
                        x += PatternFill.pitch
                    }
                    y += PatternFill.pitch
                }
                ctx.fill(p, with: shading)
            case .lines:
                var p = Path()
                var y: CGFloat = 0
                while y < size.height {
                    p.addRect(CGRect(x: 0, y: y, width: size.width, height: OSStroke.gate))
                    y += PatternFill.pitch - 0.5
                }
                ctx.fill(p, with: shading)
            case .open:
                break
            }
            if pattern != .solid {
                let inset = PatternFill.outline / 2
                ctx.stroke(Path(rect.insetBy(dx: inset, dy: inset)), with: shading, lineWidth: PatternFill.outline)
            }
        }
        .accessibilityHidden(true)
    }
}

/// One part of an allocation: its label, its exact value and its share text ("42.1%").
public struct KitShare: Identifiable, Sendable {
    public let id: String
    public let label: String
    public let value: String
    public let share: String?
    public let pattern: KitPattern?

    public init(id: String, label: String, value: String, share: String? = nil, pattern: KitPattern? = nil) {
        self.id = id
        self.label = label
        self.value = value
        self.share = share
        self.pattern = pattern
    }
}

/// A bar split by value, every part in its own print pattern, and a two-column legend under it.
public struct AllocationBar: View {
    let parts: [KitShare]
    let label: String
    let legend: Bool
    let testId: String?

    /// Bar height and gap from the web kit's allocation bar.
    private static let height: CGFloat = 30
    private static let gap: CGFloat = 2
    private static let minPart: CGFloat = 3

    /// - Parameter label: what the bar shows, read by VoiceOver: "Vault 0 by asset".
    public init(_ parts: [KitShare], label: String, legend: Bool = true, testId: String? = nil) {
        self.parts = parts
        self.label = label
        self.legend = legend
        self.testId = testId
    }

    private func pattern(_ i: Int) -> KitPattern {
        parts[i].pattern ?? KitPattern.allCases[i % KitPattern.allCases.count]
    }

    public var body: some View {
        let total = (try? KitNumber.sum(parts.map(\.value))) ?? "0"
        VStack(alignment: .leading, spacing: OSSpace.step3) {
            GeometryReader { geo in
                let usable = max(0, geo.size.width - AllocationBar.gap * CGFloat(max(0, parts.count - 1)))
                HStack(spacing: AllocationBar.gap) {
                    ForEach(Array(parts.enumerated()), id: \.element.id) { item in
                        PatternFill(pattern: pattern(item.offset), color: OSColor.Text.primary)
                            .frame(width: max(AllocationBar.minPart, usable * KitNumber.drawingFraction(item.element.value, of: total)))
                            .clipShape(RoundedRectangle(cornerRadius: OSRadius.sm / 2))
                    }
                }
            }
            .frame(height: AllocationBar.height)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(label)
            if legend {
                LazyVGrid(columns: [GridItem(.flexible(), spacing: OSSpace.step4, alignment: .leading), GridItem(.flexible(), alignment: .leading)], alignment: .leading, spacing: OSSpace.step2) {
                    ForEach(Array(parts.enumerated()), id: \.element.id) { item in
                        HStack(spacing: OSSpace.step2) {
                            PatternFill(pattern: pattern(item.offset), color: OSColor.Text.primary)
                                .frame(width: OSSpace.step3, height: OSSpace.step3)
                                .clipShape(RoundedRectangle(cornerRadius: OSRadius.sm / 2))
                            Text(item.element.label)
                                .kitText(OSType.bodySmall)
                                .foregroundColor(OSColor.Text.primary)
                                .lineLimit(1)
                                .truncationMode(.tail)
                            Spacer(minLength: 0)
                            if let share = item.element.share {
                                Text(share)
                                    .kitText(OSType.monoSmall, numeric: true)
                                    .foregroundColor(OSColor.Text.muted)
                                    .lineLimit(1)
                                    .fixedSize()
                            }
                        }
                        .accessibilityElement(children: .combine)
                    }
                }
            }
        }
        .kitTestId(testId)
    }
}

public enum KitGaugeTone: Sendable {
    case ink, pass, review, stop

    var color: Color {
        switch self {
        case .ink: return OSColor.Text.primary
        case .pass: return OSColor.Verdict.pass
        case .review: return OSColor.Verdict.review
        case .stop: return OSColor.Verdict.stop
        }
    }
}

/// A thin track filled to a percent, with the change from `before` hatched and the value beside it.
public struct KitGauge: View {
    let value: String
    let before: String?
    let tone: KitGaugeTone
    let text: String?
    let label: String
    let testId: String?

    /// Track height from the web kit's gauge.
    private static let height: CGFloat = 6

    /// - Parameters:
    ///   - value: percent 0...100 as an exact decimal string.
    ///   - label: read by VoiceOver: "Share 42.1%".
    public init(value: String, before: String? = nil, tone: KitGaugeTone = .ink, text: String? = nil, label: String, testId: String? = nil) {
        self.value = value
        self.before = before
        self.tone = tone
        self.text = text
        self.label = label
        self.testId = testId
    }

    public var body: some View {
        let now = KitNumber.drawingFraction(value, of: "100")
        let was = before.map { KitNumber.drawingFraction($0, of: "100") }
        HStack(spacing: OSSpace.step2) {
            GeometryReader { geo in
                let w = geo.size.width
                ZStack(alignment: .leading) {
                    OSColor.Surface.inset
                    if let was {
                        let lo = min(now, was)
                        let hi = max(now, was)
                        tone.color.frame(width: w * lo)
                        PatternFill(pattern: .hatch, color: now >= was ? OSColor.Verdict.pass : OSColor.Text.muted)
                            .frame(width: w * (hi - lo))
                            .offset(x: w * lo)
                    } else {
                        tone.color.frame(width: w * now)
                    }
                }
            }
            .frame(minWidth: OSSpace.step8, maxWidth: .infinity)
            .frame(height: KitGauge.height)
            .clipShape(RoundedRectangle(cornerRadius: OSStroke.hairline))
            if let text {
                Text(text)
                    .kitText(OSType.monoSmall, numeric: true)
                    .foregroundColor(OSColor.Text.secondary)
                    .lineLimit(1)
                    .fixedSize()
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(label)
        .kitTestId(testId)
    }
}
