import CoreGraphics
import Foundation

/// Rounding to the display places, always named at the call site.
public enum KitRounding: Sendable {
    case towardZero, awayFromZero, floor, ceil, halfEven
}

public enum KitSign: Sendable {
    /// A sign only on negative values.
    case negative
    /// "+" on positive values too, for signed changes.
    case always
}

/// Sign, grouped whole part and fraction digits of a value at a fixed number of places.
public struct KitDecimalParts: Equatable, Sendable {
    public let negative: Bool
    public let zero: Bool
    public let whole: String
    public let fraction: String
}

public enum KitNumberError: Error, Equatable {
    case notExact(String)
    case notRaw(String)
    case places(Int)
}

/// Display formats for money, token amounts, percentages and leverage, lifted from packages/ui-web
/// `format/number.ts`. Inputs are exact decimal strings and raw integer strings from the contracts;
/// every step is digit-string arithmetic, so no value passes through a `Double` or a `Decimal`.
/// Signs use the true minus (U+2212); a unit is joined to its number by a no-break space.
public enum KitNumber {
    public static let minus = "\u{2212}"
    public static let nbsp = "\u{00A0}"

    struct Parsed: Equatable {
        var negative: Bool
        var whole: String
        var fraction: String
    }

    /// Parses `-?(0|[1-9][0-9]*)(\.[0-9]+)?`.
    static func parse(_ value: String) throws -> Parsed {
        var s = Substring(value)
        var negative = false
        if s.first == "-" {
            negative = true
            s = s.dropFirst()
        }
        let pieces = s.split(separator: ".", maxSplits: 1, omittingEmptySubsequences: false)
        let whole = String(pieces.first ?? "")
        let fraction = pieces.count > 1 ? String(pieces[1]) : ""
        let digits: (String) -> Bool = { !$0.isEmpty && $0.allSatisfy { $0 >= "0" && $0 <= "9" } }
        guard digits(whole), whole == "0" || whole.first != "0" else { throw KitNumberError.notExact(value) }
        if pieces.count > 1 && !digits(fraction) { throw KitNumberError.notExact(value) }
        return Parsed(negative: negative, whole: whole, fraction: fraction)
    }

    static func stripLeadingZeros(_ s: String) -> String {
        let t = s.drop(while: { $0 == "0" })
        return t.isEmpty ? "0" : String(t)
    }

    /// Adds one to a string of decimal digits.
    static func increment(_ digits: String) -> String {
        var chars = Array(digits)
        var i = chars.count - 1
        while i >= 0 {
            if chars[i] == "9" {
                chars[i] = "0"
                i -= 1
            } else {
                chars[i] = Character(String((chars[i].wholeNumberValue ?? 0) + 1))
                return String(chars)
            }
        }
        return "1" + String(chars)
    }

    /// Magnitude of the value in units of 10^-places, rounded as named, and its sign.
    static func units(_ value: String, places p: Int, rounding: KitRounding) throws -> (negative: Bool, digits: String) {
        let v = try parse(value)
        var kept: String
        var up = false
        if v.fraction.count <= p {
            kept = v.whole + v.fraction + String(repeating: "0", count: p - v.fraction.count)
        } else {
            kept = v.whole + v.fraction.prefix(p)
            let dropped = v.fraction.dropFirst(p)
            if dropped.contains(where: { $0 != "0" }) {
                switch rounding {
                case .towardZero: up = false
                case .awayFromZero: up = true
                case .floor: up = v.negative
                case .ceil: up = !v.negative
                case .halfEven:
                    let first = dropped.first ?? "0"
                    let rest = dropped.dropFirst()
                    if first > "5" {
                        up = true
                    } else if first < "5" {
                        up = false
                    } else if rest.contains(where: { $0 != "0" }) {
                        up = true
                    } else {
                        let last = kept.last?.wholeNumberValue ?? 0
                        up = last % 2 == 1
                    }
                }
            }
        }
        if up { kept = increment(kept) }
        let digits = stripLeadingZeros(kept)
        return (v.negative && digits != "0", digits)
    }

    static func group(_ digits: String) -> String {
        var out = ""
        for (i, ch) in digits.enumerated() {
            if i > 0 && (digits.count - i) % 3 == 0 { out.append(",") }
            out.append(ch)
        }
        return out
    }

    public static func decimalParts(_ value: String, places p: Int, rounding: KitRounding) throws -> KitDecimalParts {
        guard p >= 0 && p <= 18 else { throw KitNumberError.places(p) }
        let u = try units(value, places: p, rounding: rounding)
        let padded = String(repeating: "0", count: max(0, p + 1 - u.digits.count)) + u.digits
        let whole = String(padded.prefix(padded.count - p))
        let fraction = p == 0 ? "" : String(padded.suffix(p))
        return KitDecimalParts(negative: u.negative, zero: u.digits == "0", whole: group(whole), fraction: fraction)
    }

    /// -1, 0 or 1.
    public static func compare(_ a: String, _ b: String) throws -> Int {
        let x = try parse(a)
        let y = try parse(b)
        let scale = max(x.fraction.count, y.fraction.count)
        func magnitude(_ p: Parsed) -> String {
            stripLeadingZeros(p.whole + p.fraction + String(repeating: "0", count: scale - p.fraction.count))
        }
        let mx = magnitude(x)
        let my = magnitude(y)
        let sx = mx == "0" ? 0 : (x.negative ? -1 : 1)
        let sy = my == "0" ? 0 : (y.negative ? -1 : 1)
        if sx != sy { return sx < sy ? -1 : 1 }
        if sx == 0 { return 0 }
        let order: Int
        if mx.count != my.count {
            order = mx.count < my.count ? -1 : 1
        } else {
            order = mx == my ? 0 : (mx < my ? -1 : 1)
        }
        return sx < 0 ? -order : order
    }

    static func sign(_ parts: KitDecimalParts, _ style: KitSign) -> String {
        if parts.zero { return "" }
        if parts.negative { return minus }
        return style == .always ? "+" : ""
    }

    static func joined(_ parts: KitDecimalParts) -> String {
        parts.fraction.isEmpty ? parts.whole : "\(parts.whole).\(parts.fraction)"
    }

    /// "$319.53", "−$1.20", with `.always` "+$0.42". Two decimals.
    public static func usd(_ value: String, _ rounding: KitRounding, sign style: KitSign = .negative) throws -> String {
        let parts = try decimalParts(value, places: 2, rounding: rounding)
        return "\(sign(parts, style))$\(joined(parts))"
    }

    /// Parts for the hero figure: sign, "$", whole dollars and ".53".
    public static func usdParts(_ value: String, _ rounding: KitRounding) throws -> (sign: String, symbol: String, whole: String, cents: String) {
        let parts = try decimalParts(value, places: 2, rounding: rounding)
        return (sign(parts, .negative), "$", parts.whole, ".\(parts.fraction)")
    }

    /// Display places for a token: SOL 4, USDC and USDT 2, others their mint decimals up to 6.
    public static func tokenPlaces(_ symbol: String, decimals: Int) -> Int {
        if symbol == "SOL" { return 4 }
        if symbol == "USDC" || symbol == "USDT" { return 2 }
        return min(max(0, decimals), 6)
    }

    /// "1.9976 SOL", "59.84 USDC".
    public static func tokenAmount(_ value: String, symbol: String, decimals: Int, _ rounding: KitRounding, sign style: KitSign = .negative) throws -> String {
        let parts = try decimalParts(value, places: tokenPlaces(symbol, decimals: decimals), rounding: rounding)
        return "\(sign(parts, style))\(joined(parts))\(nbsp)\(symbol)"
    }

    /// Exact decimal of a raw integer amount with the mint's decimals.
    public static func rawToExact(_ raw: String, decimals: Int) throws -> String {
        guard !raw.isEmpty, raw.allSatisfy({ $0 >= "0" && $0 <= "9" }), raw == "0" || raw.first != "0" else {
            throw KitNumberError.notRaw(raw)
        }
        guard decimals >= 0 && decimals <= 255 else { throw KitNumberError.places(decimals) }
        if decimals == 0 { return raw }
        let padded = String(repeating: "0", count: max(0, decimals + 1 - raw.count)) + raw
        let whole = String(padded.prefix(padded.count - decimals))
        var fraction = String(padded.suffix(decimals))
        while fraction.last == "0" { fraction.removeLast() }
        return fraction.isEmpty ? whole : "\(whole).\(fraction)"
    }

    /// "1.9976 SOL" from lamports or base units.
    public static func tokenFromRaw(_ raw: String, decimals: Int, symbol: String, _ rounding: KitRounding) throws -> String {
        try tokenAmount(rawToExact(raw, decimals: decimals), symbol: symbol, decimals: decimals, rounding)
    }

    /// "50.1%", with `.always` "+2.4%" and "−0.8%". The value is already in percent.
    public static func percent(_ value: String, places p: Int, _ rounding: KitRounding, sign style: KitSign = .negative) throws -> String {
        let parts = try decimalParts(value, places: p, rounding: rounding)
        return "\(sign(parts, style))\(joined(parts))%"
    }

    /// "2.99x".
    public static func leverage(_ value: String, _ rounding: KitRounding) throws -> String {
        "\(joined(try decimalParts(value, places: 2, rounding: rounding)))x"
    }

    private static let unitPattern = try? NSRegularExpression(pattern: "(\\d)[ \\t]+(?=(?:[A-Z][A-Za-z]{0,11}|s|min|h|d)\\b)")

    /// Joins every number to the unit after it with a no-break space, so a title never ends a line
    /// on "46,180" and starts the next with "USDC".
    public static func keepUnits(_ text: String) -> String {
        guard let re = unitPattern else { return text }
        let range = NSRange(text.startIndex..., in: text)
        return re.stringByReplacingMatches(in: text, range: range, withTemplate: "$1\(nbsp)")
    }

    /// A share of a whole as a fraction 0...1 for drawing a bar. A screen coordinate ratio, not
    /// money: it is the only place an exact value becomes a floating-point number, and nothing
    /// computed from it is shown as a figure.
    public static func drawingFraction(_ part: String, of whole: String) -> CGFloat {
        let posix = Locale(identifier: "en_US_POSIX")
        guard let p = Decimal(string: part, locale: posix), let w = Decimal(string: whole, locale: posix), w > 0, p > 0 else { return 0 }
        let ratio = NSDecimalNumber(decimal: p / w).doubleValue
        return CGFloat(min(1, max(0, ratio)))
    }

    /// Sum of exact decimals.
    public static func sum(_ values: [String]) throws -> String {
        var scale = 0
        let parsed = try values.map { try parse($0) }
        for p in parsed { scale = max(scale, p.fraction.count) }
        // Positive and negative magnitudes summed separately, then subtracted.
        var pos = "0"
        var neg = "0"
        for p in parsed {
            let m = stripLeadingZeros(p.whole + p.fraction + String(repeating: "0", count: scale - p.fraction.count))
            if p.negative { neg = add(neg, m) } else { pos = add(pos, m) }
        }
        let negative = compareMagnitude(neg, pos) > 0
        let digits = negative ? subtract(neg, pos) : subtract(pos, neg)
        let padded = String(repeating: "0", count: max(0, scale + 1 - digits.count)) + digits
        let whole = String(padded.prefix(padded.count - scale))
        var fraction = String(padded.suffix(scale))
        while fraction.last == "0" { fraction.removeLast() }
        let out = fraction.isEmpty ? whole : "\(whole).\(fraction)"
        return negative && out != "0" ? "-\(out)" : out
    }

    static func compareMagnitude(_ a: String, _ b: String) -> Int {
        let x = stripLeadingZeros(a)
        let y = stripLeadingZeros(b)
        if x.count != y.count { return x.count < y.count ? -1 : 1 }
        return x == y ? 0 : (x < y ? -1 : 1)
    }

    static func add(_ a: String, _ b: String) -> String {
        let x = Array(a.reversed()).map { $0.wholeNumberValue ?? 0 }
        let y = Array(b.reversed()).map { $0.wholeNumberValue ?? 0 }
        var out: [Int] = []
        var carry = 0
        for i in 0..<max(x.count, y.count) {
            let s = (i < x.count ? x[i] : 0) + (i < y.count ? y[i] : 0) + carry
            out.append(s % 10)
            carry = s / 10
        }
        if carry > 0 { out.append(carry) }
        return stripLeadingZeros(out.reversed().map { String($0) }.joined())
    }

    /// a − b for a ≥ b.
    static func subtract(_ a: String, _ b: String) -> String {
        let x = Array(a.reversed()).map { $0.wholeNumberValue ?? 0 }
        let y = Array(b.reversed()).map { $0.wholeNumberValue ?? 0 }
        var out: [Int] = []
        var borrow = 0
        for i in 0..<x.count {
            var d = x[i] - borrow - (i < y.count ? y[i] : 0)
            if d < 0 {
                d += 10
                borrow = 1
            } else {
                borrow = 0
            }
            out.append(d)
        }
        return stripLeadingZeros(out.reversed().map { String($0) }.joined())
    }
}
