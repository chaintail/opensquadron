import SwiftUI

public enum KitButtonTone: Sendable {
    case primary, secondary, danger, pass
}

/// Stock SwiftUI button styled by tone with `.borderedProminent` and `.bordered`, `.controlSize(.large)`
/// for primary actions, and touch targets of at least 44 pt.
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
        styledButton
            .controlSize(small ? .regular : .large)
            .frame(minHeight: 44)
            .kitTestId(testId)
    }

    @ViewBuilder
    private var styledButton: some View {
        switch tone {
        case .primary:
            Button(action: action, label: buttonLabel)
                .buttonStyle(.borderedProminent)
        case .secondary:
            Button(action: action, label: buttonLabel)
                .buttonStyle(.bordered)
        case .danger:
            Button(role: .destructive, action: action, label: buttonLabel)
                .buttonStyle(.borderedProminent)
                .tint(.red)
        case .pass:
            Button(action: action, label: buttonLabel)
                .buttonStyle(.borderedProminent)
                .tint(.green)
        }
    }

    private func buttonLabel() -> some View {
        HStack(spacing: 6) {
            if let glyph, !glyph.isArrow {
                Image(systemName: glyph.systemName)
            }
            Text(KitNumber.keepUnits(title))
                .monospacedDigit()
                .lineLimit(1)
                .minimumScaleFactor(0.8)
        }
        .frame(maxWidth: wide ? .infinity : nil)
    }
}

/// Plain SF Symbol icon button inside a 44 × 44 pt touch target. `label` names the action ("Close", "Copy").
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
            Image(systemName: glyph.systemName)
                .font(.body.weight(.medium))
                .foregroundStyle(.secondary)
                .frame(minWidth: 44, minHeight: 44)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
        .kitTestId(testId)
    }
}
