import SwiftUI

/// Draws the layers of an `OSElevation` shadow behind a rounded shape, as CSS draws box-shadow:
/// the shape grown by the spread, moved by the offset, blurred by half the blur radius.
struct KitElevationModifier: ViewModifier {
    let layers: [OSShadowLayer]
    let radius: CGFloat

    func body(content: Content) -> some View {
        content.background(
            ZStack {
                ForEach(Array(layers.enumerated()), id: \.offset) { item in
                    let layer = item.element
                    RoundedRectangle(cornerRadius: max(0, radius + layer.spread), style: .continuous)
                        .fill(layer.color)
                        .padding(-layer.spread)
                        .offset(x: layer.x, y: layer.y)
                        .blur(radius: layer.blur / 2)
                }
            }
            .allowsHitTesting(false)
            .accessibilityHidden(true)
        )
    }
}

public extension View {
    /// Shadow for things above the page: `OSElevation.card` at rest, `OSElevation.lift` for a sheet,
    /// a dock or a toast.
    func kitElevation(_ layers: [OSShadowLayer], radius: CGFloat) -> some View {
        modifier(KitElevationModifier(layers: layers, radius: radius))
    }

    /// A card: raised surface, hairline border, `radius.md`, the resting card shadow, padded by
    /// `layout.cardPadding`.
    func kitCard(padding: CGFloat = OSLayout.cardPadding) -> some View {
        let shape = RoundedRectangle(cornerRadius: OSRadius.md, style: .continuous)
        return self
            .padding(padding)
            .background(shape.fill(OSColor.Surface.raised))
            .overlay(shape.strokeBorder(OSColor.Line.subtle, lineWidth: OSStroke.hairline))
            .kitElevation(OSElevation.card, radius: OSRadius.md)
    }

    /// Stand-in content while data loads: the real component drawn with its own rows, redacted, so
    /// nothing moves when the values arrive.
    func kitLoading(_ loading: Bool) -> some View {
        redacted(reason: loading ? .placeholder : [])
            .allowsHitTesting(!loading)
    }
}

/// Lays children out in rows, wrapping to the next row when one is full. Tags and check chips.
public struct KitFlow: Layout {
    let spacing: CGFloat
    let rowSpacing: CGFloat

    public init(spacing: CGFloat = OSSpace.step2, rowSpacing: CGFloat = OSSpace.step2) {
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
        var x = bounds.minX
        var y = bounds.minY
        var rowHeight: CGFloat = 0
        for view in subviews {
            let size = view.sizeThatFits(.unspecified)
            if x > bounds.minX && x + size.width > bounds.maxX {
                y += rowHeight + rowSpacing
                x = bounds.minX
                rowHeight = 0
            }
            view.place(at: CGPoint(x: x, y: y), proposal: ProposedViewSize(size))
            x += size.width + spacing
            rowHeight = max(rowHeight, size.height)
        }
    }
}

/// A placard title with a ruler, an optional number before it and an action after it.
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
        HStack(spacing: OSSpace.step3) {
            if let number {
                Text(number)
                    .kitText(OSType.monoMicro, numeric: true)
                    .foregroundColor(OSColor.Text.muted)
                    .accessibilityHidden(true)
            }
            Text(title)
                .kitText(OSType.placard)
                .foregroundColor(OSColor.Text.secondary)
                .lineLimit(1)
                .fixedSize()
                .accessibilityAddTraits(.isHeader)
            KitRuler()
                .frame(height: OSSpace.step2)
                .frame(maxWidth: .infinity)
            action
        }
    }
}

public extension SectionHead where Action == EmptyView {
    init(_ title: String, number: String? = nil) {
        self.init(title, number: number) { EmptyView() }
    }
}

/// A hairline across the middle with a tick every `space.2`, in the tick colour.
public struct KitRuler: View {
    public init() {}

    public var body: some View {
        Canvas { ctx, size in
            let mid = (size.height / 2).rounded()
            ctx.fill(Path(CGRect(x: 0, y: mid, width: size.width, height: OSStroke.hairline)), with: .color(OSColor.Line.subtle))
            var x: CGFloat = 0
            var ticks = Path()
            while x <= size.width {
                ticks.addRect(CGRect(x: x, y: 0, width: OSStroke.hairline, height: size.height))
                x += OSSpace.step2
            }
            ctx.fill(ticks, with: .color(OSColor.Line.tick))
        }
        .accessibilityHidden(true)
    }
}
