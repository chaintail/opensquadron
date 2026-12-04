import SwiftUI

/// The brand mark loaded unaltered from `packages/ui-tokens/brand/` via the `BrandMark` asset.
/// Automatically adapts between light (`mark.svg`) and dark (`mark-night.svg`) system appearances,
/// or tints with `color` when a caller specifies one.
public struct KitMark: View {
    let color: Color?

    public init() {
        self.color = nil
    }

    public init(color: Color) {
        self.color = color
    }

    public var body: some View {
        Group {
            if let color {
                Image("BrandMark")
                    .renderingMode(.template)
                    .resizable()
                    .scaledToFit()
                    .foregroundStyle(color)
            } else {
                Image("BrandMark")
                    .resizable()
                    .scaledToFit()
            }
        }
        .aspectRatio(1, contentMode: .fit)
        .accessibilityHidden(true)
    }
}

/// Product name set in the stock system headline font.
public struct KitWordmark: View {
    let color: Color

    public init(color: Color = .primary) {
        self.color = color
    }

    public var body: some View {
        Text("OpenSquadron")
            .font(.headline)
            .foregroundStyle(color)
            .lineLimit(1)
            .fixedSize()
            .accessibilityLabel("OpenSquadron")
    }
}
