import SwiftUI
import UIKit

/// Paper, raised surface, brand and ink, resolved through the system appearance.
/// Use a dark solid fill with white labels in both appearances for prominent controls.
enum TreasuryStyle {
    static let paper = adaptive(0xf7f8f4, 0x101713)
    static let raised = adaptive(0xffffff, 0x1a241e)
    static let accent = adaptive(0x204c3b, 0x78d7ab)
    static let wash = adaptive(0xe4ecde, 0x223e31)
    static let muted = adaptive(0x59665c, 0xa9c2b2)
    static let solid = adaptive(0x204c3b, 0x2f6a49)
    static let gap: CGFloat = 8
    static let inset: CGFloat = 16
    static let section: CGFloat = 24
    static let radius: CGFloat = 12
    static let target: CGFloat = 44

    private static func adaptive(_ day: UInt32, _ night: UInt32) -> Color {
        Color(uiColor: UIColor { traits in
            let rgb = traits.userInterfaceStyle == .dark ? night : day
            return UIColor(
                red: CGFloat(rgb >> 16) / 255,
                green: CGFloat((rgb >> 8) & 255) / 255,
                blue: CGFloat(rgb & 255) / 255,
                alpha: 1
            )
        })
    }
}

extension View {
    func treasuryList() -> some View {
        listStyle(.insetGrouped)
            .scrollContentBackground(.hidden)
            .background(TreasuryStyle.paper)
            .tint(TreasuryStyle.accent)
            .kitImmediateTouches()
    }
}
