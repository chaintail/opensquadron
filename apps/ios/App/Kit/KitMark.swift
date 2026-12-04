import CoreText
import SwiftUI
import UIKit

/// The mark: four darts in a diamond, drawn from the path data in `OSMark`.
public struct KitMark: View {
    let color: Color

    public init(color: Color = OSColor.Text.primary) {
        self.color = color
    }

    private static let darts: Path = {
        var all = Path()
        for d in [OSMark.Darts.north, OSMark.Darts.west, OSMark.Darts.east, OSMark.Darts.south] {
            all.addPath(KitPathData.path(d))
        }
        return all
    }()

    public var body: some View {
        GeometryReader { geo in
            let side = min(geo.size.width, geo.size.height)
            let scale = side / KitPathData.viewBoxSide(OSMark.viewBox)
            KitMark.darts
                .applying(CGAffineTransform(scaleX: scale, y: scale))
                .fill(color)
                .offset(x: (geo.size.width - side) / 2, y: (geo.size.height - side) / 2)
        }
        .aspectRatio(1, contentMode: .fit)
        .accessibilityHidden(true)
    }
}

/// "OPEN" in the light wordmark role followed by "SQUADRON" in the heavy one, no space. A brand
/// lockup: it keeps its size at every Dynamic Type size.
public struct KitWordmark: View {
    let color: Color

    public init(color: Color = OSColor.Text.primary) {
        self.color = color
    }

    public var body: some View {
        let light = OSType.wordmarkLight
        let heavy = OSType.wordmark
        let lightFont = KitType.uiFont(light, size: light.size)
        let heavyFont = KitType.uiFont(heavy, size: heavy.size)
        return (
            Text("OPEN").font(Font(lightFont as CTFont)).tracking(light.size * CGFloat(light.trackingEm))
                + Text("SQUADRON").font(Font(heavyFont as CTFont)).tracking(heavy.size * CGFloat(heavy.trackingEm))
        )
        .foregroundColor(color)
        .lineLimit(1)
        .fixedSize()
        .accessibilityLabel("OpenSquadron")
    }
}
