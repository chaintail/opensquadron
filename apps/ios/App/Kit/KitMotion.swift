import SwiftUI
import UIKit

/// Control values of a cubic Bezier timing curve.
public struct OSCurve: Equatable, Sendable {
    public let x1: Double
    public let y1: Double
    public let x2: Double
    public let y2: Double

    public init(x1: Double, y1: Double, x2: Double, y2: Double) {
        self.x1 = x1
        self.y1 = y1
        self.x2 = x2
        self.y2 = y2
    }
}

/// Standard SwiftUI animations used by the kit.
public enum KitMotion {
    /// Duration of transient value-change highlights and copy confirmations (ms).
    public static let highlightDurationMs = 1000

    public static func seconds(_ ms: Int) -> Double {
        Double(ms) / 1000
    }

    public static func curve(_ c: OSCurve, ms: Int) -> Animation {
        .timingCurve(c.x1, c.y1, c.x2, c.y2, duration: seconds(ms))
    }

    /// Brief press feedback animation.
    public static var press: Animation { .easeOut(duration: 0.12) }

    /// Quick state return (such as a hold released early).
    public static var fast: Animation { .easeOut(duration: 0.15) }

    /// Standard system transition.
    public static var normal: Animation { .default }

    /// Value-change highlight fade-out.
    public static var highlight: Animation { .easeOut(duration: seconds(highlightDurationMs)) }
}

/// Subtle stock press feedback for custom-layout buttons. Disabled controls do not animate;
/// Reduce Motion disables scaling.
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
            .opacity(configuration.isPressed && isEnabled ? 0.65 : 1)
            .scaleEffect(configuration.isPressed && isEnabled && !reduceMotion ? 0.97 : 1)
            .animation(KitMotion.press, value: configuration.isPressed)
    }
}

/// Turns off a scroll view's touch delay so interactive controls respond on the first frame.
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

    /// Sets the accessibility identifier used by UI tests, keeping children reachable.
    @ViewBuilder
    func kitTestId(_ id: String?) -> some View {
        if let id {
            accessibilityIdentifier(id)
        } else {
            self
        }
    }
}

/// Haptics prepared ahead of the moment they fire so the tick lands with the visual change.
public enum KitHaptics {
    private static let selection = UISelectionFeedbackGenerator()

    /// A selection tick, for segmented controls.
    public static func selectionChanged() {
        selection.selectionChanged()
        selection.prepare()
    }
}
