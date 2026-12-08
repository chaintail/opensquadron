import SwiftUI

/// Print patterns so colour is never the only signal in an allocation bar or legend.
public enum KitPattern: CaseIterable, Sendable {
    case solid, hatch, cross, dots, lines, open
}

/// Fills its frame with a simple pattern in a system semantic colour.
struct PatternFill: View {
    let pattern: KitPattern
    let color: Color
    private static let pitch: CGFloat = 5
    private static let outline: CGFloat = 1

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
                diagonals(true, width: 1.5)
            case .cross:
                diagonals(true, width: 1)
                diagonals(false, width: 1)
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
                    p.addRect(CGRect(x: 0, y: y, width: size.width, height: 1))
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

/// A segmented allocation bar using system semantic colours and patterns, with a `LabeledContent`
/// legend beneath it.
public struct AllocationBar: View {
    let parts: [KitShare]
    let label: String
    let legend: Bool
    let testId: String?

    private static let height: CGFloat = 14
    private static let gap: CGFloat = 2
    private static let minPart: CGFloat = 4

    /// - Parameter label: what the bar shows, read by VoiceOver: "Vault 0 by asset".
    public init(_ parts: [KitShare], label: String, legend: Bool = true, testId: String? = nil) {
        self.parts = parts
        self.label = label
        self.legend = legend
        self.testId = testId
    }

    private func pattern(_ i: Int) -> KitPattern {
        parts[i].pattern ?? .solid
    }

    private func segmentColor(_ i: Int) -> Color {
        switch i % 5 {
        case 0: return .accentColor
        case 1: return .green
        case 2: return .orange
        case 3: return .secondary
        default: return .red
        }
    }

    public var body: some View {
        let total = (try? KitNumber.sum(parts.map(\.value))) ?? "0"
        VStack(alignment: .leading, spacing: 12) {
            GeometryReader { geo in
                let usable = max(0, geo.size.width - AllocationBar.gap * CGFloat(max(0, parts.count - 1)))
                HStack(spacing: AllocationBar.gap) {
                    ForEach(Array(parts.enumerated()), id: \.element.id) { item in
                        PatternFill(pattern: pattern(item.offset), color: segmentColor(item.offset))
                            .frame(width: max(AllocationBar.minPart, usable * KitNumber.drawingFraction(item.element.value, of: total)))
                            .clipShape(RoundedRectangle(cornerRadius: 4, style: .continuous))
                    }
                }
            }
            .frame(height: AllocationBar.height)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(label)
            if legend {
                VStack(spacing: 8) {
                    ForEach(Array(parts.enumerated()), id: \.element.id) { item in
                        LabeledContent {
                            if let share = item.element.share {
                                Text(share)
                                    .font(.subheadline.monospacedDigit())
                                    .foregroundStyle(.secondary)
                            }
                        } label: {
                            HStack(spacing: 8) {
                                PatternFill(pattern: pattern(item.offset), color: segmentColor(item.offset))
                                    .frame(width: 12, height: 12)
                                    .clipShape(RoundedRectangle(cornerRadius: 3, style: .continuous))
                                Text(item.element.label)
                                    .font(.subheadline)
                                    .foregroundStyle(.primary)
                                    .lineLimit(1)
                            }
                        }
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
        case .ink: return .accentColor
        case .pass: return .green
        case .review: return .orange
        case .stop: return .red
        }
    }
}

/// Stock linear `ProgressView` tinted by tone, with an optional marker for the prior value and the
/// formatted label beside it.
public struct KitGauge: View {
    let value: String
    let before: String?
    let tone: KitGaugeTone
    let text: String?
    let label: String
    let testId: String?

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
        HStack(spacing: 12) {
            ProgressView(value: Double(now))
                .progressViewStyle(.linear)
                .tint(tone.color)
                .overlay {
                    if let was {
                        GeometryReader { geo in
                            Capsule()
                                .fill(Color.secondary)
                                .frame(width: 2, height: 10)
                                .position(x: max(1, min(geo.size.width - 1, geo.size.width * was)), y: geo.size.height / 2)
                        }
                        .allowsHitTesting(false)
                    }
                }
            if let text {
                Text(text)
                    .font(.footnote.monospacedDigit())
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                    .fixedSize()
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(label)
        .kitTestId(testId)
    }
}
