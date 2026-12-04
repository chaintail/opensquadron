import SwiftUI

public enum KitButtonTone: Sendable {
    case primary, secondary, danger, pass
}

/// Opacity of a disabled control (docs/design/screens/cut1/README.md, acknowledgement gate: 40%).
let kitDisabledOpacity = 0.4

/// A button. Labels start with the verb ("Approve 12,500 USDC"). 52 pt tall (`layout.controlHeight`);
/// small is 38 pt visible inside a 44 pt hit area. Press: `KitPressStyle`.
public struct KitButton: View {
    let title: String
    let tone: KitButtonTone
    let small: Bool
    let wide: Bool
    let glyph: KitGlyph?
    let testId: String?
    let action: () -> Void

    public init(_ title: String, tone: KitButtonTone = .secondary, small: Bool = false, wide: Bool = false, glyph: KitGlyph? = nil, testId: String? = nil, action: @escaping () -> Void) {
        self.title = title
        self.tone = tone
        self.small = small
        self.wide = wide
        self.glyph = glyph
        self.testId = testId
        self.action = action
    }

    public var body: some View {
        Button(action: action) {
            HStack(spacing: OSSpace.step2) {
                if let glyph { KitGlyphView(glyph, size: OSLayout.iconSmall) }
                Text(KitNumber.keepUnits(title))
                    .kitText(small ? OSType.buttonSmall : OSType.button, numeric: true)
                    .lineLimit(1)
            }
        }
        .buttonStyle(KitButtonStyle(tone: tone, small: small, wide: wide))
        .kitTestId(testId)
    }
}

struct KitButtonStyle: ButtonStyle {
    let tone: KitButtonTone
    let small: Bool
    let wide: Bool

    func makeBody(configuration: Configuration) -> some View {
        KitButtonBody(configuration: configuration, tone: tone, small: small, wide: wide)
    }
}

private struct KitButtonBody: View {
    let configuration: ButtonStyleConfiguration
    let tone: KitButtonTone
    let small: Bool
    let wide: Bool
    @Environment(\.isEnabled) private var isEnabled
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var fill: Color {
        switch tone {
        case .primary: return OSColor.Text.primary
        case .secondary: return OSColor.Surface.raised
        case .danger: return OSColor.Verdict.stop
        case .pass: return OSColor.Verdict.pass
        }
    }

    private var ink: Color {
        tone == .secondary ? OSColor.Text.primary : OSColor.Text.inverse
    }

    var body: some View {
        let height = small ? OSLayout.controlHeightSmall : OSLayout.controlHeight
        let shape = RoundedRectangle(cornerRadius: OSRadius.sm, style: .continuous)
        configuration.label
            .foregroundColor(ink)
            .padding(.horizontal, small ? OSSpace.step3 : OSSpace.step4)
            .frame(maxWidth: wide ? .infinity : nil)
            .frame(height: height)
            .background(shape.fill(fill))
            .overlay(shape.strokeBorder(tone == .secondary ? OSColor.Line.strong : Color.clear, lineWidth: OSStroke.hairline))
            .contentShape(shape)
            .opacity(isEnabled ? 1 : kitDisabledOpacity)
            .scaleEffect(configuration.isPressed && isEnabled && !reduceMotion ? OSMotion.pressScale : 1)
            .animation(KitMotion.press, value: configuration.isPressed)
            .padding(.vertical, max(0, (OSLayout.touchTargetIos - height) / 2))
            .contentShape(Rectangle())
    }
}

/// A round 40 pt icon button inside a 44 pt hit area. `label` names the action ("Close", "Copy").
public struct KitIconButton: View {
    let glyph: KitGlyph
    let label: String
    let testId: String?
    let action: () -> Void

    public init(_ glyph: KitGlyph, label: String, testId: String? = nil, action: @escaping () -> Void) {
        self.glyph = glyph
        self.label = label
        self.testId = testId
        self.action = action
    }

    public var body: some View {
        Button(action: action) {
            KitGlyphView(glyph, size: OSLayout.icon)
        }
        .buttonStyle(KitIconButtonStyle())
        .accessibilityLabel(label)
        .kitTestId(testId)
    }
}

private struct KitIconButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        KitIconButtonBody(configuration: configuration)
    }
}

private struct KitIconButtonBody: View {
    let configuration: ButtonStyleConfiguration
    @Environment(\.isEnabled) private var isEnabled
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        configuration.label
            .foregroundColor(configuration.isPressed ? OSColor.Icon.primary : OSColor.Icon.secondary)
            .frame(width: OSLayout.iconButton, height: OSLayout.iconButton)
            .background(Circle().fill(configuration.isPressed ? OSColor.Surface.sunken : Color.clear))
            .scaleEffect(configuration.isPressed && isEnabled && !reduceMotion ? OSMotion.pressScale : 1)
            .animation(KitMotion.press, value: configuration.isPressed)
            .opacity(isEnabled ? 1 : kitDisabledOpacity)
            .frame(width: OSLayout.touchTargetIos, height: OSLayout.touchTargetIos)
            .contentShape(Rectangle())
    }
}
