import CoreText
import SwiftUI
import UIKit

/// Fonts for the type roles of `OSType`: Archivo and Martian Mono (bundled, `UIAppFonts`) at the
/// role's weight and width axes, tabular figures on request, scaled with Dynamic Type.
public enum KitType {
    private static let weightAxis = 0x7767_6874 // "wght"
    private static let widthAxis = 0x7764_7468 // "wdth"
    private static var cache: [String: UIFont] = [:]
    private static let lock = NSLock()

    private struct Face {
        let name: String
        let weightMin: Double
        let weightMax: Double
        let widthMin: Double
        let widthMax: Double
    }

    private static let sans = Face(
        name: OSFontFace.Sans.name, weightMin: OSFontFace.Sans.weightMin, weightMax: OSFontFace.Sans.weightMax,
        widthMin: OSFontFace.Sans.widthMin, widthMax: OSFontFace.Sans.widthMax
    )
    private static let mono = Face(
        name: OSFontFace.Mono.name, weightMin: OSFontFace.Mono.weightMin, weightMax: OSFontFace.Mono.weightMax,
        widthMin: OSFontFace.Mono.widthMin, widthMax: OSFontFace.Mono.widthMax
    )

    /// The role's font at `size` points. `numeric` turns on tabular figures.
    public static func uiFont(_ role: OSTypeRole, size: CGFloat, numeric: Bool = false) -> UIFont {
        let face = role.family == .sans ? sans : mono
        let weight = min(max(role.weight, face.weightMin), face.weightMax)
        let width = min(max(role.width, face.widthMin), face.widthMax)
        let key = "\(face.name)|\(size)|\(weight)|\(width)|\(numeric)"
        lock.lock()
        defer { lock.unlock() }
        if let hit = cache[key] { return hit }
        var attributes: [UIFontDescriptor.AttributeName: Any] = [
            .family: face.name,
            UIFontDescriptor.AttributeName(rawValue: kCTFontVariationAttribute as String): [
                NSNumber(value: weightAxis): NSNumber(value: weight),
                NSNumber(value: widthAxis): NSNumber(value: width),
            ],
        ]
        if numeric {
            attributes[.featureSettings] = [[
                UIFontDescriptor.FeatureKey.type: kNumberSpacingType,
                UIFontDescriptor.FeatureKey.selector: kMonospacedNumbersSelector,
            ]]
        }
        let font = UIFont(descriptor: UIFontDescriptor(fontAttributes: attributes), size: size)
        cache[key] = font
        return font
    }

    /// Size before Dynamic Type: the narrow size on windows up to `OSLayout.narrowMax` wide.
    public static func baseSize(_ role: OSTypeRole, narrow: Bool) -> CGFloat {
        narrow ? role.sizeNarrow : role.size
    }

    /// `size` scaled for a Dynamic Type size, as the system scales body text.
    public static func scaled(_ size: CGFloat, for typeSize: DynamicTypeSize) -> CGFloat {
        let traits = UITraitCollection(preferredContentSizeCategory: category(typeSize))
        return UIFontMetrics.default.scaledValue(for: size, compatibleWith: traits)
    }

    /// Roles that never wrap (placards, tags, small mono chips) stop growing at xxxLarge.
    public static func capsAtXXXLarge(_ role: OSTypeRole) -> Bool {
        role.uppercase || (role.family == .mono && role.size <= OSType.monoSmall.size)
    }

    /// Extra space between lines so a wrapped text keeps the role's line height.
    public static func lineSpacing(_ role: OSTypeRole, size: CGFloat, font: UIFont) -> CGFloat {
        max(0, size * CGFloat(role.lineHeight) - font.lineHeight)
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
    /// True on windows up to `OSLayout.narrowMax` wide (iPhone SE and mini): roles use their narrow size.
    var kitNarrow: Bool {
        get { self[KitNarrowKey.self] }
        set { self[KitNarrowKey.self] = newValue }
    }
}

/// Applies a type role: family, axes, size (narrow and Dynamic Type), line height, tracking and case.
struct KitTextModifier: ViewModifier {
    let role: OSTypeRole
    let numeric: Bool
    let capped: Bool
    let fixedSize: CGFloat?

    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.kitNarrow) private var narrow

    func body(content: Content) -> some View {
        let base = fixedSize ?? KitType.baseSize(role, narrow: narrow)
        let size = KitType.scaled(base, for: capped ? min(typeSize, .xxxLarge) : typeSize)
        let font = KitType.uiFont(role, size: size, numeric: numeric)
        return content
            .font(Font(font as CTFont))
            .tracking(size * CGFloat(role.trackingEm))
            .lineSpacing(KitType.lineSpacing(role, size: size, font: font))
            .textCase(role.uppercase ? .uppercase : nil)
    }
}

public extension View {
    /// Sets text in a role of `OSType`. `numeric` gives tabular figures; `size` replaces the role's
    /// size before Dynamic Type (the hero's half-size cents).
    func kitText(_ role: OSTypeRole, numeric: Bool = false, size: CGFloat? = nil) -> some View {
        modifier(KitTextModifier(role: role, numeric: numeric, capped: KitType.capsAtXXXLarge(role), fixedSize: size))
    }
}
