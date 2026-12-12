import SwiftUI
import UIKit

/// Folio's forest green on light surfaces, with a brighter tint on dark material.
enum KitFolio {
    static let accent = Color(uiColor: UIColor { traits in
        if traits.userInterfaceStyle == .dark {
            return UIColor(red: 120.0 / 255, green: 215.0 / 255, blue: 171.0 / 255, alpha: 1)
        }
        return UIColor(red: 32.0 / 255, green: 76.0 / 255, blue: 59.0 / 255, alpha: 1)
    })
}
