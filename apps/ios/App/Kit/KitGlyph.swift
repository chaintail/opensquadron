import SwiftUI
import UIKit

/// Semantic glyph identifiers backed by stock SF Symbols. Each carries an accessible name for
/// standalone icon contexts; controls supply their own action label.
public enum KitGlyph: String, CaseIterable, Sendable {
    case check, x, close, bang, dash, dart, dartOpen, play, back, right, up, down, copy, clock, spark
    /// Opens outside the app.
    case out
    /// Read again.
    case refresh
    /// Navigation glyphs for tabs and toolbars.
    case treasury, assets, queue, hedge, navigator, squad, updown, more, settings, wallet

    /// Stock SF Symbol name (all available on iOS 16+).
    public var systemName: String {
        switch self {
        case .check: return "checkmark"
        case .x: return "xmark"
        case .close: return "xmark"
        case .bang: return "exclamationmark.triangle"
        case .dash: return "minus"
        case .dart: return "diamond.fill"
        case .dartOpen: return "cpu"
        case .play: return "play.fill"
        case .back: return "chevron.backward"
        case .right: return "chevron.forward"
        case .up: return "arrow.up"
        case .down: return "arrow.down"
        case .copy: return "doc.on.doc"
        case .clock: return "clock"
        case .spark: return "sparkles"
        case .out: return "arrow.up.right"
        case .refresh: return "arrow.clockwise"
        case .treasury: return "building.columns"
        case .assets: return "chart.pie"
        case .queue: return "list.bullet.rectangle"
        case .hedge: return "arrow.left.arrow.right"
        case .navigator: return "safari"
        case .squad: return "person.3"
        case .updown: return "chevron.up.chevron.down"
        case .more: return "ellipsis"
        case .settings: return "gearshape"
        case .wallet: return "wallet.pass"
        }
    }

    /// True for directional arrows that must not appear inside buttons.
    var isArrow: Bool {
        switch self {
        case .back, .right, .up, .down, .out, .updown:
            return true
        default:
            return false
        }
    }

    /// Name read by VoiceOver where the glyph stands alone as a hint.
    public var accessibleName: String {
        switch self {
        case .check: return "Passed"
        case .bang: return "Review"
        case .x: return "Stop"
        case .right: return "to"
        case .up: return "above"
        case .down: return "below"
        case .refresh: return "Refresh"
        case .copy: return "Copy"
        case .out: return "Opens outside the app"
        case .dartOpen: return "Agent"
        case .close: return "Close"
        case .back: return "Back"
        case .more: return "More"
        case .assets: return "Assets"
        case .settings: return "Settings"
        case .wallet: return "Wallet"
        default: return rawValue
        }
    }

    /// The SF Symbol rendered into a template image `side` points square, for UIKit callers.
    public func templateImage(side: CGFloat) -> UIImage {
        let config = UIImage.SymbolConfiguration(pointSize: side * 0.78, weight: .regular)
        let symbol = UIImage(systemName: systemName, withConfiguration: config)
        let format = UIGraphicsImageRendererFormat.default()
        let image = UIGraphicsImageRenderer(size: CGSize(width: side, height: side), format: format).image { _ in
            guard let symbol else { return }
            let fit = min(side / max(1, symbol.size.width), side / max(1, symbol.size.height), 1)
            let drawSize = CGSize(width: symbol.size.width * fit, height: symbol.size.height * fit)
            let origin = CGPoint(x: (side - drawSize.width) / 2, y: (side - drawSize.height) / 2)
            symbol.withTintColor(.black, renderingMode: .alwaysOriginal).draw(in: CGRect(origin: origin, size: drawSize))
        }
        return image.withRenderingMode(.alwaysTemplate)
    }
}

/// An SF Symbol glyph drawn in the current foreground colour, `size` points square.
public struct KitGlyphView: View {
    let glyph: KitGlyph
    let size: CGFloat

    public init(_ glyph: KitGlyph, size: CGFloat = 20) {
        self.glyph = glyph
        self.size = size
    }

    public var body: some View {
        Image(systemName: glyph.systemName)
            .font(.system(size: size * 0.85, weight: .medium))
            .frame(width: size, height: size)
            .accessibilityHidden(true)
    }
}

/// Parses simple SVG polygon path strings ("M32 5 42 25 32 20 22 25Z"): absolute moves and lines,
/// closed by Z.
public enum KitPathData {
    public static func path(_ data: String) -> Path {
        var path = Path()
        var numbers: [CGFloat] = []
        var command: Character = "M"
        var started = false

        func flush() {
            var i = 0
            while i + 1 < numbers.count {
                let point = CGPoint(x: numbers[i], y: numbers[i + 1])
                if command == "M" && !started {
                    path.move(to: point)
                    started = true
                } else {
                    path.addLine(to: point)
                }
                i += 2
            }
            numbers.removeAll()
        }

        var token = ""
        func endNumber() {
            if let value = Double(token) { numbers.append(CGFloat(value)) }
            token = ""
        }

        for ch in data {
            switch ch {
            case "M", "L", "Z", "m", "l", "z":
                endNumber()
                flush()
                if ch == "Z" || ch == "z" {
                    path.closeSubpath()
                    started = false
                } else {
                    command = ch == "m" ? "M" : (ch == "l" ? "L" : ch)
                    if command == "M" { started = false }
                }
            case " ", ",", "\n", "\t":
                endNumber()
            case "-":
                endNumber()
                token = "-"
            case ".":
                if token.contains(".") { endNumber() }
                token.append(ch)
            default:
                token.append(ch)
            }
        }
        endNumber()
        flush()
        return path
    }

    /// Width of a square "0 0 64 64" view box.
    public static func viewBoxSide(_ viewBox: String) -> CGFloat {
        let parts = viewBox.split(separator: " ").compactMap { Double($0) }
        return parts.count == 4 ? CGFloat(parts[2]) : 24
    }
}
