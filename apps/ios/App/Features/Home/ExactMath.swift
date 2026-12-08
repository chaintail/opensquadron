import Foundation

/// Exact arbitrary-precision decimal string arithmetic for iOS features.
/// Money, prices and raw token amounts never pass through `Double` or `Float`.
public enum ExactMath {
    private struct ParsedDecimal {
        let negative: Bool
        /// Unsigned integer digits with leading zeros stripped ("0" for zero).
        let digits: String
        /// Number of digits after the decimal point (>= 0).
        let scale: Int
    }

    private static func parse(_ raw: String) -> ParsedDecimal? {
        var s = Substring(raw.trimmingCharacters(in: .whitespacesAndNewlines))
        guard !s.isEmpty else { return nil }
        var negative = false
        if s.first == "-" {
            negative = true
            s = s.dropFirst()
        } else if s.first == "+" {
            s = s.dropFirst()
        }
        let parts = s.split(separator: ".", maxSplits: 1, omittingEmptySubsequences: false)
        guard let wholeSub = parts.first, !wholeSub.isEmpty else { return nil }
        let fracSub = parts.count > 1 ? parts[1] : Substring("")
        let whole = String(wholeSub)
        let frac = String(fracSub)
        guard whole.allSatisfy({ $0 >= "0" && $0 <= "9" }) else { return nil }
        if parts.count > 1 && (frac.isEmpty || !frac.allSatisfy({ $0 >= "0" && $0 <= "9" })) {
            return nil
        }
        let combined = stripLeadingZeros(whole + frac)
        if combined == "0" {
            return ParsedDecimal(negative: false, digits: "0", scale: 0)
        }
        return ParsedDecimal(negative: negative, digits: combined, scale: frac.count)
    }

    private static func stripLeadingZeros(_ digits: String) -> String {
        let trimmed = digits.drop(while: { $0 == "0" })
        return trimmed.isEmpty ? "0" : String(trimmed)
    }

    private static func format(negative: Bool, digits: String, scale: Int) -> String {
        let clean = stripLeadingZeros(digits)
        if clean == "0" { return "0" }
        let sign = negative ? "-" : ""
        if scale <= 0 {
            return sign + clean + String(repeating: "0", count: -scale)
        }
        let padded = String(repeating: "0", count: max(0, scale + 1 - clean.count)) + clean
        let whole = String(padded.prefix(padded.count - scale))
        var frac = String(padded.suffix(scale))
        while frac.last == "0" { frac.removeLast() }
        return frac.isEmpty ? "\(sign)\(whole)" : "\(sign)\(whole).\(frac)"
    }

    private static func compareUnsigned(_ a: String, _ b: String) -> Int {
        let x = stripLeadingZeros(a)
        let y = stripLeadingZeros(b)
        if x.count != y.count { return x.count < y.count ? -1 : 1 }
        return x == y ? 0 : (x < y ? -1 : 1)
    }

    private static func addUnsigned(_ a: String, _ b: String) -> String {
        let x = Array(a.utf8).reversed().map { Int($0 - 48) }
        let y = Array(b.utf8).reversed().map { Int($0 - 48) }
        var out: [Int] = []
        out.reserveCapacity(max(x.count, y.count) + 1)
        var carry = 0
        for i in 0..<max(x.count, y.count) {
            let sum = (i < x.count ? x[i] : 0) + (i < y.count ? y[i] : 0) + carry
            out.append(sum % 10)
            carry = sum / 10
        }
        if carry > 0 { out.append(carry) }
        return stripLeadingZeros(out.reversed().map(String.init).joined())
    }

    /// Requires a >= b.
    private static func subtractUnsigned(_ a: String, _ b: String) -> String {
        let x = Array(a.utf8).reversed().map { Int($0 - 48) }
        let y = Array(b.utf8).reversed().map { Int($0 - 48) }
        var out: [Int] = []
        out.reserveCapacity(x.count)
        var borrow = 0
        for i in 0..<x.count {
            var diff = x[i] - borrow - (i < y.count ? y[i] : 0)
            if diff < 0 {
                diff += 10
                borrow = 1
            } else {
                borrow = 0
            }
            out.append(diff)
        }
        return stripLeadingZeros(out.reversed().map(String.init).joined())
    }

    private static func multiplyUnsigned(_ a: String, _ b: String) -> String {
        let x = stripLeadingZeros(a)
        let y = stripLeadingZeros(b)
        if x == "0" || y == "0" { return "0" }
        let dx = Array(x.utf8).reversed().map { Int($0 - 48) }
        let dy = Array(y.utf8).reversed().map { Int($0 - 48) }
        var acc = [Int](repeating: 0, count: dx.count + dy.count)
        for i in 0..<dx.count {
            var carry = 0
            for j in 0..<dy.count {
                let prod = acc[i + j] + dx[i] * dy[j] + carry
                acc[i + j] = prod % 10
                carry = prod / 10
            }
            var k = i + dy.count
            while carry > 0 {
                let sum = acc[k] + carry
                acc[k] = sum % 10
                carry = sum / 10
                k += 1
            }
        }
        return stripLeadingZeros(acc.reversed().map(String.init).joined())
    }

    /// Integer long division of positive digit strings returning (quotient, remainder).
    private static func divideUnsigned(_ dividend: String, _ divisor: String) -> (quotient: String, remainder: String) {
        let num = stripLeadingZeros(dividend)
        let den = stripLeadingZeros(divisor)
        if den == "0" { return ("0", "0") }
        if compareUnsigned(num, den) < 0 { return ("0", num) }
        // Precompute multiples 1...9 of divisor for fast digit extraction.
        var multiples: [String] = ["0", den]
        for k in 2...9 {
            multiples.append(addUnsigned(multiples[k - 1], den))
        }
        var quotientChars: [Character] = []
        var rem = "0"
        for ch in num {
            rem = stripLeadingZeros(rem == "0" ? String(ch) : rem + String(ch))
            var q = 0
            if compareUnsigned(rem, den) >= 0 {
                // Binary or reverse scan over 1...9
                for d in stride(from: 9, through: 1, by: -1) {
                    if compareUnsigned(rem, multiples[d]) >= 0 {
                        q = d
                        rem = subtractUnsigned(rem, multiples[d])
                        break
                    }
                }
            }
            if !quotientChars.isEmpty || q > 0 {
                quotientChars.append(Character(String(q)))
            }
        }
        return (quotientChars.isEmpty ? "0" : String(quotientChars), stripLeadingZeros(rem))
    }

    /// Exact sum of unsigned decimal integer strings (raw token base units).
    public static func sumRawIntegers(_ values: [String]) -> String {
        var acc = "0"
        for raw in values {
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty, trimmed.allSatisfy({ $0 >= "0" && $0 <= "9" }) else { continue }
            acc = addUnsigned(acc, stripLeadingZeros(trimmed))
        }
        return acc
    }

    public static func abs(_ value: String) -> String {
        value.hasPrefix("-") ? String(value.dropFirst()) : value
    }

    public static func compare(_ a: String, _ b: String) -> Int {
        (try? KitNumber.compare(a, b)) ?? 0
    }

    public static func sum(_ values: [String]) -> String {
        (try? KitNumber.sum(values)) ?? "0"
    }

    public static func multiply(_ a: String, _ b: String) -> String {
        guard let x = parse(a), let y = parse(b) else { return "0" }
        let product = multiplyUnsigned(x.digits, y.digits)
        let negative = x.negative != y.negative && product != "0"
        return format(negative: negative, digits: product, scale: x.scale + y.scale)
    }

    /// Exact decimal division rounded to `places` decimal places using the named rounding mode.
    public static func divide(_ a: String, _ b: String, places: Int, rounding: KitRounding) -> String {
        guard places >= 0, let x = parse(a), let y = parse(b), y.digits != "0" else {
            return "0"
        }
        if x.digits == "0" { return "0" }
        let negative = x.negative != y.negative
        // Compute (x.digits / 10^x.scale) / (y.digits / 10^y.scale) * 10^places
        // = (x.digits * 10^(y.scale + places)) / (y.digits * 10^x.scale)
        let shift = y.scale + places - x.scale
        let scaledNum: String
        let scaledDen: String
        if shift >= 0 {
            scaledNum = x.digits + String(repeating: "0", count: shift)
            scaledDen = y.digits
        } else {
            scaledNum = x.digits
            scaledDen = y.digits + String(repeating: "0", count: -shift)
        }
        let (q, rem) = divideUnsigned(scaledNum, scaledDen)
        var rounded = q
        if rem != "0" {
            let up: Bool
            switch rounding {
            case .towardZero:
                up = false
            case .awayFromZero:
                up = true
            case .floor:
                up = negative
            case .ceil:
                up = !negative
            case .halfEven:
                let twiceRem = addUnsigned(rem, rem)
                let cmp = compareUnsigned(twiceRem, scaledDen)
                if cmp > 0 {
                    up = true
                } else if cmp < 0 {
                    up = false
                } else {
                    let lastDigit = rounded.last?.wholeNumberValue ?? 0
                    up = lastDigit % 2 == 1
                }
            }
            if up {
                rounded = addUnsigned(rounded, "1")
            }
        }
        return format(negative: negative, digits: rounded, scale: places)
    }

    /// Exact `(part / total) * 100` rounded to `places`.
    public static func sharePercent(part: String, of total: String, places: Int = 1, rounding: KitRounding = .halfEven) -> String {
        guard compare(total, "0") > 0 else { return "0" }
        return divide(multiply(part, "100"), total, places: places, rounding: rounding)
    }

    /// Exact decimal string trimmed of trailing fractional zeros for base sizes ("1.00", "0.0025").
    public static func baseSize(_ value: String, rounding: KitRounding = .halfEven) -> String {
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        let fracCount: Int
        if let dot = trimmed.firstIndex(of: ".") {
            var frac = trimmed[trimmed.index(after: dot)...]
            while frac.last == "0" { frac = frac.dropLast() }
            fracCount = frac.count
        } else {
            fracCount = 0
        }
        let places = min(6, max(2, fracCount))
        guard let parts = try? KitNumber.decimalParts(trimmed, places: places, rounding: rounding) else {
            return trimmed
        }
        return "\(parts.whole).\(parts.fraction)"
    }
}
