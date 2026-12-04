import SwiftUI
import UIKit

/// Animations built from `OSMotion`. Durations and curves come only from the token file.
public enum KitMotion {
    public static func seconds(_ ms: Int) -> Double {
        Double(ms) / 1000
    }

    public static func curve(_ c: OSCurve, ms: Int) -> Animation {
        .timingCurve(c.x1, c.y1, c.x2, c.y2, duration: seconds(ms))
    }

    /// Press down and release: `motion.pressMs` on the press curve.
    public static var press: Animation { curve(OSMotion.Easing.press, ms: OSMotion.pressMs) }

    /// Colour changes and a hold released early: `motion.fastMs`, ease out.
    public static var fast: Animation { curve(OSMotion.Ease.out, ms: OSMotion.fastMs) }

    /// Small enters and exits (a new approval dart): `motion.normalMs`, ease out.
    public static var normal: Animation { curve(OSMotion.Ease.out, ms: OSMotion.normalMs) }

    /// The value-change tint fading out: `motion.highlightMs`, ease out.
    public static var highlight: Animation { curve(OSMotion.Ease.out, ms: OSMotion.highlightMs) }
}

/// Press feedback for every kit control: scale to `motion.pressScale` over `motion.pressMs` in the
/// first frame, released from wherever it is. Disabled controls do not scale; with Reduce Motion on
/// nothing scales.
public struct KitPressStyle: ButtonStyle {
    public init() {}

    public func makeBody(configuration: Configuration) -> some View {
        KitPressBody(configuration: configuration)
    }
}

private struct KitPressBody: View {
    let configuration: ButtonStyleConfiguration
    @Environment(\.isEnabled) private var isEnabled
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        configuration.label
            .scaleEffect(configuration.isPressed && isEnabled && !reduceMotion ? OSMotion.pressScale : 1)
            .animation(KitMotion.press, value: configuration.isPressed)
    }
}

/// Turns off the scroll view's touch delay (about 150 ms) so a control inside it shows its press in
/// the first frame. Put it once on the content of each ScrollView or List.
public struct KitImmediateTouches: UIViewRepresentable {
    public init() {}

    public func makeUIView(context: Context) -> FinderView {
        FinderView()
    }

    public func updateUIView(_ uiView: FinderView, context: Context) {
        uiView.apply()
    }

    public final class FinderView: UIView {
        override public func didMoveToWindow() {
            super.didMoveToWindow()
            apply()
        }

        func apply() {
            var view: UIView? = superview
            while let current = view {
                if let scroll = current as? UIScrollView {
                    scroll.delaysContentTouches = false
                    return
                }
                view = current.superview
            }
        }
    }
}

public extension View {
    /// See `KitImmediateTouches`.
    func kitImmediateTouches() -> some View {
        background(KitImmediateTouches().allowsHitTesting(false).accessibilityHidden(true))
    }

    /// Sets the identifier tests find this element by (`s05`, `s10-approve`), keeping its children
    /// reachable when it is a container.
    @ViewBuilder
    func kitTestId(_ id: String?) -> some View {
        if let id {
            accessibilityIdentifier(id)
        } else {
            self
        }
    }
}

/// Haptics prepared ahead of the moment they fire, so the tick lands with the visual change.
public enum KitHaptics {
    private static let selection = UISelectionFeedbackGenerator()

    /// A selection tick, for segmented controls.
    public static func selectionChanged() {
        selection.selectionChanged()
        selection.prepare()
    }
}
