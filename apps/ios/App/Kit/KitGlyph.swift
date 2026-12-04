import SwiftUI
import UIKit

/// The glyph set of the reference entry, drawn on its own grid with one stroke weight per glyph as
/// drawn there (packages/ui-web `Glyph`). Hints on screen are these glyphs, never sentences; each
/// keeps an accessible name. Decorative where drawn: controls carry their own name.
public enum KitGlyph: String, CaseIterable, Sendable {
    case check, x, close, bang, dash, dart, dartOpen, play, back, right, up, down, copy, clock, spark
    /// Opens outside the app (↗).
    case out
    /// Read again (↻).
    case refresh
    /// Navigation glyphs of the reference entry's rail and tab bar.
    case treasury, queue, hedge, navigator, squad, updown, more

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
        default: return rawValue
        }
    }

    struct Part {
        let path: Path
        let fill: Bool
        let width: CGFloat
    }

    /// Side of the square grid the parts are drawn on.
    var grid: CGFloat {
        switch self {
        case .dart, .dartOpen: return KitPathData.viewBoxSide(OSGlyph.viewBox)
        default: return OSLayout.icon
        }
    }

    var parts: [Part] {
        func stroke(_ w: CGFloat, _ build: (inout Path) -> Void) -> Part {
            var p = Path()
            build(&p)
            return Part(path: p, fill: false, width: w)
        }
        func fill(_ build: (inout Path) -> Void) -> Part {
            var p = Path()
            build(&p)
            return Part(path: p, fill: true, width: 0)
        }
        func lines(_ p: inout Path, _ points: [(CGFloat, CGFloat)]) {
            guard let first = points.first else { return }
            p.move(to: CGPoint(x: first.0, y: first.1))
            for pt in points.dropFirst() { p.addLine(to: CGPoint(x: pt.0, y: pt.1)) }
        }
        func polygon(_ p: inout Path, _ points: [(CGFloat, CGFloat)]) {
            lines(&p, points)
            p.closeSubpath()
        }
        switch self {
        case .check:
            return [stroke(3) { lines(&$0, [(5, 12.5), (10, 17.2), (19, 7)]) }]
        case .x, .close:
            let w: CGFloat = self == .x ? 3 : 1.8
            return [stroke(w) {
                lines(&$0, [(6.5, 6.5), (17.5, 17.5)])
                lines(&$0, [(17.5, 6.5), (6.5, 17.5)])
            }]
        case .bang:
            return [stroke(3.2) {
                lines(&$0, [(12, 5.5), (12, 14)])
                lines(&$0, [(12, 18.2), (12, 18.5)])
            }]
        case .dash:
            return [stroke(3) { lines(&$0, [(7, 12), (17, 12)]) }]
        case .dart:
            return [Part(path: KitPathData.path(OSGlyph.dart), fill: true, width: 0)]
        case .dartOpen:
            return [Part(path: KitPathData.path(OSGlyph.dartOpen), fill: false, width: OSStroke.emphasis)]
        case .play:
            return [fill { polygon(&$0, [(7.5, 4.8), (7.5, 19.2), (19, 12)]) }]
        case .back:
            return [stroke(1.8) { lines(&$0, [(15, 5), (8, 12), (15, 19)]) }]
        case .right:
            return [stroke(1.8) { lines(&$0, [(9, 5), (16, 12), (9, 19)]) }]
        case .up:
            return [stroke(2.4) {
                lines(&$0, [(12, 19), (12, 5.5)])
                lines(&$0, [(6, 11.5), (12, 5.5), (18, 11.5)])
            }]
        case .down:
            return [stroke(2.4) {
                lines(&$0, [(12, 5), (12, 18.5)])
                lines(&$0, [(6, 12.5), (12, 18.5), (18, 12.5)])
            }]
        case .copy:
            return [stroke(OSStroke.icon) {
                $0.addRoundedRect(in: CGRect(x: 8.5, y: 8.5, width: 11.5, height: 11.5), cornerSize: CGSize(width: 1.6, height: 1.6))
                $0.move(to: CGPoint(x: 15.5, y: 8.5))
                $0.addArc(tangent1End: CGPoint(x: 15.5, y: 4), tangent2End: CGPoint(x: 4, y: 4), radius: 1.6)
                $0.addArc(tangent1End: CGPoint(x: 4, y: 4), tangent2End: CGPoint(x: 4, y: 15.5), radius: 1.6)
                $0.addArc(tangent1End: CGPoint(x: 4, y: 15.5), tangent2End: CGPoint(x: 8.5, y: 15.5), radius: 1.6)
                $0.addLine(to: CGPoint(x: 8.5, y: 15.5))
            }]
        case .clock:
            return [stroke(1.8) {
                $0.addEllipse(in: CGRect(x: 3.8, y: 3.8, width: 16.4, height: 16.4))
                lines(&$0, [(12, 7.5), (12, 12), (15, 14)])
            }]
        case .spark:
            return [fill { polygon(&$0, [(12, 3.5), (13.9, 10.1), (20.5, 12), (13.9, 13.9), (12, 20.5), (10.1, 13.9), (3.5, 12), (10.1, 10.1)]) }]
        case .out:
            return [stroke(1.8) {
                lines(&$0, [(7, 17), (17, 7)])
                lines(&$0, [(9.5, 7), (17, 7), (17, 14.5)])
            }]
        case .refresh:
            return [stroke(1.8) {
                $0.addArc(center: CGPoint(x: 12, y: 12), radius: 7, startAngle: .degrees(-60), endAngle: .degrees(240), clockwise: false)
                lines(&$0, [(15.6, 3.2), (15.5, 6), (18.3, 6.2)])
            }]
        case .treasury:
            return [stroke(OSStroke.icon) {
                $0.addRoundedRect(in: CGRect(x: 3.5, y: 4.5, width: 17, height: 14), cornerSize: CGSize(width: 1.6, height: 1.6))
                $0.addEllipse(in: CGRect(x: 8.8, y: 8.3, width: 6.4, height: 6.4))
                lines(&$0, [(12, 8.3), (12, 6.8)])
                lines(&$0, [(12, 16.2), (12, 14.7)])
                lines(&$0, [(15.2, 11.5), (16.7, 11.5)])
                lines(&$0, [(7.3, 11.5), (8.8, 11.5)])
                lines(&$0, [(6.5, 18.5), (6.5, 20.3)])
                lines(&$0, [(17.5, 18.5), (17.5, 20.3)])
            }]
        case .queue:
            return [stroke(OSStroke.icon) {
                for y: CGFloat in [4, 9.9, 15.8] {
                    $0.addRoundedRect(in: CGRect(x: 3.5, y: y, width: 17, height: 4.2), cornerSize: CGSize(width: 0.8, height: 0.8))
                    lines(&$0, [(7, y), (7, y + 4.2)])
                }
            }]
        case .hedge:
            return [stroke(OSStroke.icon) {
                lines(&$0, [(8, 20), (8, 4.5)])
                lines(&$0, [(4.5, 8), (8, 4.5), (11.5, 8)])
                lines(&$0, [(16, 4), (16, 19.5)])
                lines(&$0, [(12.5, 16), (16, 19.5), (19.5, 16)])
            }]
        case .navigator:
            return [
                stroke(OSStroke.icon) {
                    $0.addEllipse(in: CGRect(x: 3.4, y: 3.4, width: 17.2, height: 17.2))
                    polygon(&$0, [(12, 5.8), (14.3, 12), (12, 18.2), (9.7, 12)])
                },
                fill { polygon(&$0, [(12, 5.8), (14.3, 12), (9.7, 12)]) },
            ]
        case .squad:
            return [stroke(1.5) {
                polygon(&$0, [(12, 2.8), (15.3, 9.4), (12, 7.8), (8.7, 9.4)])
                polygon(&$0, [(6.2, 8.8), (9.5, 15.4), (6.2, 13.8), (2.9, 15.4)])
                polygon(&$0, [(17.8, 8.8), (21.1, 15.4), (17.8, 13.8), (14.5, 15.4)])
                polygon(&$0, [(12, 14.6), (15.3, 21.2), (12, 19.6), (8.7, 21.2)])
            }]
        case .updown:
            return [stroke(1.8) {
                lines(&$0, [(7, 9.5), (12, 4.5), (17, 9.5)])
                lines(&$0, [(7, 14.5), (12, 19.5), (17, 14.5)])
            }]
        case .more:
            let r = OSStroke.icon
            return [fill {
                for y: CGFloat in [5, 12, 19] {
                    $0.addEllipse(in: CGRect(x: 12 - r, y: y - r, width: 2 * r, height: 2 * r))
                }
            }]
        }
    }

    /// The glyph as a template image `side` points square, for tab bar items and UIKit.
    public func templateImage(side: CGFloat) -> UIImage {
        let scale = side / grid
        let format = UIGraphicsImageRendererFormat.default()
        let image = UIGraphicsImageRenderer(size: CGSize(width: side, height: side), format: format).image { ctx in
            let cg = ctx.cgContext
            cg.scaleBy(x: scale, y: scale)
            cg.setLineCap(.round)
            cg.setLineJoin(.round)
            UIColor.black.setFill()
            UIColor.black.setStroke()
            for part in parts {
                cg.addPath(part.path.cgPath)
                if part.fill {
                    cg.fillPath()
                } else {
                    cg.setLineWidth(part.width)
                    cg.strokePath()
                }
            }
        }
        return image.withRenderingMode(.alwaysTemplate)
    }
}

/// A glyph drawn in the current foreground colour, `size` points square.
public struct KitGlyphView: View {
    let glyph: KitGlyph
    let size: CGFloat

    public init(_ glyph: KitGlyph, size: CGFloat = OSLayout.icon) {
        self.glyph = glyph
        self.size = size
    }

    public var body: some View {
        let scale = size / glyph.grid
        let transform = CGAffineTransform(scaleX: scale, y: scale)
        ZStack {
            ForEach(Array(glyph.parts.enumerated()), id: \.offset) { item in
                let path = item.element.path.applying(transform)
                if item.element.fill {
                    path.fill()
                } else {
                    path.stroke(style: StrokeStyle(lineWidth: item.element.width * scale, lineCap: .round, lineJoin: .round))
                }
            }
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
}

/// Polygons from the token file's path data ("M32 5 42 25 32 20 22 25Z"): absolute moves and
/// lines, closed by Z. The mark, the signer dart and the glyph darts are drawn from these strings.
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
        return parts.count == 4 ? CGFloat(parts[2]) : OSLayout.icon
    }
}
