import SwiftUI
import UIKit

/// One type role mapped to a stock Dynamic Type text style, weight and design.
public struct OSTypeRole: Equatable, Sendable {
    public let textStyle: Font.TextStyle
    public let uiTextStyle: UIFont.TextStyle
    public let weight: Font.Weight
    public let monospaced: Bool
    public let uppercase: Bool
    public let capsAtXXXLarge: Bool

    public init(
        textStyle: Font.TextStyle,
        uiTextStyle: UIFont.TextStyle,
        weight: Font.Weight = .regular,
        monospaced: Bool = false,
        uppercase: Bool = false,
        capsAtXXXLarge: Bool = false
    ) {
        self.textStyle = textStyle
        self.uiTextStyle = uiTextStyle
        self.weight = weight
        self.monospaced = monospaced
        self.uppercase = uppercase
        self.capsAtXXXLarge = capsAtXXXLarge
    }

    /// Nominal point size at the default Dynamic Type category (`.large`).
    public var size: CGFloat {
        let traits = UITraitCollection(preferredContentSizeCategory: .large)
        return UIFont.preferredFont(forTextStyle: uiTextStyle, compatibleWith: traits).pointSize
    }
}

/// Stock iOS Dynamic Type roles used across the kit and screens.
public enum OSType {
    public static let display = OSTypeRole(textStyle: .largeTitle, uiTextStyle: .largeTitle, weight: .bold)
    public static let metric = OSTypeRole(textStyle: .title2, uiTextStyle: .title2, weight: .semibold)
    public static let title = OSTypeRole(textStyle: .title2, uiTextStyle: .title2, weight: .bold)
    public static let pageTitle = OSTypeRole(textStyle: .title2, uiTextStyle: .title2, weight: .bold)
    public static let detailTitle = OSTypeRole(textStyle: .title2, uiTextStyle: .title2, weight: .semibold)
    public static let figure = OSTypeRole(textStyle: .headline, uiTextStyle: .headline, weight: .semibold)
    public static let value = OSTypeRole(textStyle: .headline, uiTextStyle: .headline, weight: .semibold)
    public static let heading = OSTypeRole(textStyle: .headline, uiTextStyle: .headline, weight: .semibold)
    public static let squadName = OSTypeRole(textStyle: .subheadline, uiTextStyle: .subheadline, weight: .semibold)
    public static let rowTitle = OSTypeRole(textStyle: .headline, uiTextStyle: .headline, weight: .semibold)
    public static let label = OSTypeRole(textStyle: .subheadline, uiTextStyle: .subheadline, weight: .semibold)
    public static let body = OSTypeRole(textStyle: .body, uiTextStyle: .body, weight: .regular)
    public static let bodySmall = OSTypeRole(textStyle: .subheadline, uiTextStyle: .subheadline, weight: .regular)
    public static let caption = OSTypeRole(textStyle: .footnote, uiTextStyle: .footnote, weight: .regular)
    public static let button = OSTypeRole(textStyle: .headline, uiTextStyle: .headline, weight: .semibold)
    public static let buttonSmall = OSTypeRole(textStyle: .subheadline, uiTextStyle: .subheadline, weight: .semibold)
    public static let placard = OSTypeRole(textStyle: .footnote, uiTextStyle: .footnote, weight: .semibold, capsAtXXXLarge: true)
    public static let tabLabel = OSTypeRole(textStyle: .caption, uiTextStyle: .caption1, weight: .medium, capsAtXXXLarge: true)
    public static let tableHead = OSTypeRole(textStyle: .footnote, uiTextStyle: .footnote, weight: .semibold, capsAtXXXLarge: true)
    public static let tag = OSTypeRole(textStyle: .caption, uiTextStyle: .caption1, weight: .medium, capsAtXXXLarge: true)
    public static let wordmark = OSTypeRole(textStyle: .headline, uiTextStyle: .headline, weight: .semibold)
    public static let wordmarkLight = OSTypeRole(textStyle: .headline, uiTextStyle: .headline, weight: .regular)
    public static let wordmarkSplash = OSTypeRole(textStyle: .title2, uiTextStyle: .title2, weight: .semibold)
    public static let wordmarkSplashLight = OSTypeRole(textStyle: .title2, uiTextStyle: .title2, weight: .regular)
    public static let callsign = OSTypeRole(textStyle: .footnote, uiTextStyle: .footnote, weight: .semibold)
    public static let mono = OSTypeRole(textStyle: .footnote, uiTextStyle: .footnote, weight: .regular, monospaced: true)
    public static let identifier = OSTypeRole(textStyle: .footnote, uiTextStyle: .footnote, weight: .regular, monospaced: true)
    public static let monoData = OSTypeRole(textStyle: .footnote, uiTextStyle: .footnote, weight: .regular, monospaced: true)
    public static let monoField = OSTypeRole(textStyle: .footnote, uiTextStyle: .footnote, weight: .regular, monospaced: true)
    public static let monoSmall = OSTypeRole(textStyle: .caption, uiTextStyle: .caption1, weight: .regular, monospaced: true, capsAtXXXLarge: true)
    public static let monoMicro = OSTypeRole(textStyle: .caption, uiTextStyle: .caption1, weight: .regular, monospaced: true, capsAtXXXLarge: true)
    public static let raw = OSTypeRole(textStyle: .footnote, uiTextStyle: .footnote, weight: .regular, monospaced: true)
    public static let badge = OSTypeRole(textStyle: .caption, uiTextStyle: .caption1, weight: .semibold, capsAtXXXLarge: true)
    public static let memberLine = OSTypeRole(textStyle: .footnote, uiTextStyle: .footnote, weight: .regular)
    public static let memberName = OSTypeRole(textStyle: .footnote, uiTextStyle: .footnote, weight: .semibold)
    public static let memberCount = OSTypeRole(textStyle: .title2, uiTextStyle: .title2, weight: .semibold)
}

/// System font helpers for Dynamic Type roles. No bundled or custom font files are used.
public enum KitType {
    /// SwiftUI system font for `role` using its Dynamic Type text style.
    public static func font(_ role: OSTypeRole, numeric: Bool = false) -> Font {
        let base = Font.system(role.textStyle, design: role.monospaced ? .monospaced : .default, weight: role.weight)
        return (numeric || role.monospaced) ? base.monospacedDigit() : base
    }

    /// System UIFont at `size` points. `numeric` enables tabular digits; monospaced roles use the
    /// system monospaced face.
    public static func uiFont(_ role: OSTypeRole, size: CGFloat, numeric: Bool = false) -> UIFont {
        let weight = uiWeight(role.weight)
        if role.monospaced {
            return UIFont.monospacedSystemFont(ofSize: size, weight: weight)
        }
        if numeric {
            return UIFont.monospacedDigitSystemFont(ofSize: size, weight: weight)
        }
        return UIFont.systemFont(ofSize: size, weight: weight)
    }

    /// Size before Dynamic Type at the default category.
    public static func baseSize(_ role: OSTypeRole, narrow: Bool) -> CGFloat {
        role.size
    }

    /// `size` scaled for a Dynamic Type size, as the system scales body text.
    public static func scaled(_ size: CGFloat, for typeSize: DynamicTypeSize) -> CGFloat {
        let traits = UITraitCollection(preferredContentSizeCategory: category(typeSize))
        return UIFontMetrics.default.scaledValue(for: size, compatibleWith: traits)
    }

    /// Roles that stay single-line (tags, small mono chips) cap Dynamic Type growth at xxxLarge.
    public static func capsAtXXXLarge(_ role: OSTypeRole) -> Bool {
        role.capsAtXXXLarge
    }

    /// System Dynamic Type fonts carry standard leading, so no extra line spacing is added.
    public static func lineSpacing(_ role: OSTypeRole, size: CGFloat, font: UIFont) -> CGFloat {
        0
    }

    static func uiWeight(_ weight: Font.Weight) -> UIFont.Weight {
        switch weight {
        case .ultraLight: return .ultraLight
        case .thin: return .thin
        case .light: return .light
        case .regular: return .regular
        case .medium: return .medium
        case .semibold: return .semibold
        case .bold: return .bold
        case .heavy: return .heavy
        case .black: return .black
        default: return .regular
        }
    }

    static func category(_ size: DynamicTypeSize) -> UIContentSizeCategory {
        switch size {
        case .xSmall: return .extraSmall
        case .small: return .small
        case .medium: return .medium
        case .large: return .large
        case .xLarge: return .extraLarge
        case .xxLarge: return .extraExtraLarge
        case .xxxLarge: return .extraExtraExtraLarge
        case .accessibility1: return .accessibilityMedium
        case .accessibility2: return .accessibilityLarge
        case .accessibility3: return .accessibilityExtraLarge
        case .accessibility4: return .accessibilityExtraExtraLarge
        case .accessibility5: return .accessibilityExtraExtraExtraLarge
        @unknown default: return .large
        }
    }
}

private struct KitNarrowKey: EnvironmentKey {
    static let defaultValue = false
}

public extension EnvironmentValues {
    /// True on compact-width phones (iPhone SE and mini).
    var kitNarrow: Bool {
        get { self[KitNarrowKey.self] }
        set { self[KitNarrowKey.self] = newValue }
    }
}

/// Applies a Dynamic Type role with optional tabular digits.
struct KitTextModifier: ViewModifier {
    let role: OSTypeRole
    let numeric: Bool
    let capped: Bool
    let fixedSize: CGFloat?

    @Environment(\.dynamicTypeSize) private var typeSize

    func body(content: Content) -> some View {
        let baseView = content
            .font(resolvedFont)
            .textCase(role.uppercase ? .uppercase : nil)
        if capped {
            baseView.dynamicTypeSize(...DynamicTypeSize.xxxLarge)
        } else {
            baseView
        }
    }

    private var resolvedFont: Font {
        if let fixedSize {
            let scaled = KitType.scaled(fixedSize, for: capped ? min(typeSize, .xxxLarge) : typeSize)
            let base = Font.system(size: scaled, weight: role.weight, design: role.monospaced ? .monospaced : .default)
            return (numeric || role.monospaced) ? base.monospacedDigit() : base
        }
        return KitType.font(role, numeric: numeric)
    }
}

public extension View {
    /// Sets text in a system Dynamic Type role. `numeric` enables `.monospacedDigit()`.
    func kitText(_ role: OSTypeRole, numeric: Bool = false, size: CGFloat? = nil) -> some View {
        modifier(KitTextModifier(role: role, numeric: numeric, capped: KitType.capsAtXXXLarge(role), fixedSize: size))
    }
}
