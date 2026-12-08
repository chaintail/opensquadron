import SwiftUI

/// Kept for source compatibility with callers referencing shadow layers; stock iOS uses no custom shadows.
public struct OSShadowLayer: Equatable, Sendable {
    public let x: CGFloat
    public let y: CGFloat
    public let blur: CGFloat
    public let spread: CGFloat
    public let color: Color

    public init(x: CGFloat, y: CGFloat, blur: CGFloat, spread: CGFloat, color: Color) {
        self.x = x
        self.y = y
        self.blur = blur
        self.spread = spread
        self.color = color
    }
}

public extension View {
    /// Kept for API compatibility; stock iOS surfaces rely on system grouping rather than custom shadows.
    func kitElevation(_ layers: [OSShadowLayer], radius: CGFloat) -> some View {
        self
    }

    /// A stock grouped card surface with continuous corners and no custom shadow or border.
    func kitCard(padding: CGFloat = 16) -> some View {
        self
            .padding(padding)
            .background(
                Color(.secondarySystemGroupedBackground),
                in: RoundedRectangle(cornerRadius: 12, style: .continuous)
            )
    }

    /// Stand-in content while data loads: the real component redacted so layout does not jump.
    func kitLoading(_ loading: Bool) -> some View {
        redacted(reason: loading ? .placeholder : [])
            .allowsHitTesting(!loading)
    }
}

/// Lays children out in rows, wrapping to the next row when one is full.
public struct KitFlow: Layout {
    let spacing: CGFloat
    let rowSpacing: CGFloat

    public init(spacing: CGFloat = 8, rowSpacing: CGFloat = 8) {
        self.spacing = spacing
        self.rowSpacing = rowSpacing
    }

    public func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let width = proposal.width ?? .infinity
        var x: CGFloat = 0
        var y: CGFloat = 0
        var rowHeight: CGFloat = 0
        var widest: CGFloat = 0
        for view in subviews {
            let size = view.sizeThatFits(.unspecified)
            if x > 0 && x + size.width > width {
                y += rowHeight + rowSpacing
                x = 0
                rowHeight = 0
            }
            x += size.width + spacing
            widest = max(widest, x - spacing)
            rowHeight = max(rowHeight, size.height)
        }
        return CGSize(width: proposal.width ?? widest, height: y + rowHeight)
    }

    public func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var rows: [[(LayoutSubview, CGSize)]] = []
        var current: [(LayoutSubview, CGSize)] = []
        var x: CGFloat = 0
        for view in subviews {
            let size = view.sizeThatFits(.unspecified)
            if !current.isEmpty && x + size.width > bounds.width {
                rows.append(current)
                current = []
                x = 0
            }
            current.append((view, size))
            x += size.width + spacing
        }
        if !current.isEmpty { rows.append(current) }

        var y = bounds.minY
        for row in rows {
            let rowHeight = row.map(\.1.height).max() ?? 0
            var rx = bounds.minX
            for (view, size) in row {
                view.place(at: CGPoint(x: rx, y: y + (rowHeight - size.height) / 2), proposal: ProposedViewSize(size))
                rx += size.width + spacing
            }
            y += rowHeight + rowSpacing
        }
    }
}

/// A stock section header with an optional leading number and trailing action.
public struct SectionHead<Action: View>: View {
    let title: String
    let number: String?
    let action: Action

    public init(_ title: String, number: String? = nil, @ViewBuilder action: () -> Action) {
        self.title = title
        self.number = number
        self.action = action()
    }

    public var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            if let number {
                Text(number)
                    .font(.footnote.monospacedDigit())
                    .foregroundStyle(.secondary)
                    .accessibilityHidden(true)
            }
            Text(title)
                .font(.footnote.weight(.semibold))
                .foregroundStyle(.secondary)
                .lineLimit(1)
                .accessibilityAddTraits(.isHeader)
            Spacer(minLength: 0)
            action
        }
    }
}

public extension SectionHead where Action == EmptyView {
    init(_ title: String, number: String? = nil) {
        self.init(title, number: number) { EmptyView() }
    }
}

/// Stock system divider.
public struct KitRuler: View {
    public init() {}

    public var body: some View {
        Divider()
            .accessibilityHidden(true)
    }
}
