import Foundation

/// Exact base-10 string arithmetic for money, prices and token amounts.
/// Every operation uses digit-string math with explicit rounding and never passes values through Double.
public enum ExactDecimalMath {
    private struct Parsed {
        let negative: Bool
        let whole: String
        let fraction: String
    }

    public static func negate(_ value: String) -> String {
        guard let p = parse(value) else { return value }
        if isZeroDigits(p.whole) && isZeroDigits(p.fraction) { return "0" }
        let body = p.fraction.isEmpty ? p.whole : "\(p.whole).\(p.fraction)"
        return p.negative ? body : "-\(body)"
    }

    public static func abs(_ value: String) -> String {
        guard let p = parse(value) else { return value }
        let body = p.fraction.isEmpty ? p.whole : "\(p.whole).\(p.fraction)"
        return body
    }

    public static func add(_ a: String, _ b: String) -> String {
        (try? KitNumber.sum([a, b])) ?? "0"
    }

    public static func subtract(_ a: String, _ b: String) -> String {
        (try? KitNumber.sum([a, negate(b)])) ?? "0"
    }

    public static func multiply(_ a: String, _ b: String) -> String {
        guard let pa = parse(a), let pb = parse(b) else { return "0" }
        let scale = pa.fraction.count + pb.fraction.count
        let da = stripLeadingZeros(pa.whole + pa.fraction)
        let db = stripLeadingZeros(pb.whole + pb.fraction)
        if da == "0" || db == "0" { return "0" }
        let product = multiplyUnsigned(da, db)
        let negative = pa.negative != pb.negative
        return formatScaled(digits: product, scale: scale, negative: negative)
    }

    public static func divide(
        _ numerator: String,
        by denominator: String,
        places: Int,
        rounding: KitRounding
    ) -> String {
        guard places >= 0 && places <= 18,
              let pn = parse(numerator),
              let pd = parse(denominator)
        else { return "0" }

        let dn = stripLeadingZeros(pn.whole + pn.fraction)
        let dd = stripLeadingZeros(pd.whole + pd.fraction)
        guard dd != "0" else { return "0" }
        if dn == "0" { return "0" }

        let negative = pn.negative != pd.negative
        // Target integer quotient = floor(|n| / |d| * 10^places) with exact remainder.
        let shift = places + pd.fraction.count - pn.fraction.count
        let scaledNum: String
        let scaledDen: String
        if shift >= 0 {
            scaledNum = dn + String(repeating: "0", count: shift)
            scaledDen = dd
        } else {
            scaledNum = dn
            scaledDen = dd + String(repeating: "0", count: -shift)
        }

        let (quotient, remainder) = divModUnsigned(scaledNum, scaledDen)
        var roundedQuotient = quotient
        if remainder != "0" {
            let roundUp: Bool
            switch rounding {
            case .towardZero:
                roundUp = false
            case .awayFromZero:
                roundUp = true
            case .floor:
                roundUp = negative
            case .ceil:
                roundUp = !negative
            case .halfEven:
                let twiceRem = multiplyUnsigned(remainder, "2")
                let cmp = compareUnsigned(twiceRem, scaledDen)
                if cmp > 0 {
                    roundUp = true
                } else if cmp < 0 {
                    roundUp = false
                } else {
                    let lastDigit = quotient.last?.wholeNumberValue ?? 0
                    roundUp = (lastDigit % 2) == 1
                }
            }
            if roundUp {
                roundedQuotient = addUnsigned(roundedQuotient, "1")
            }
        }
        return formatScaled(digits: roundedQuotient, scale: places, negative: negative)
    }

    /// Percentage `part / whole * 100` rounded toward zero to 2 decimal places.
    public static func percentOf(_ part: String, whole: String) -> String {
        guard ((try? KitNumber.compare(whole, "0")) ?? 0) > 0 else { return "0" }
        return divide(multiply(abs(part), "100"), by: whole, places: 2, rounding: .towardZero)
    }

    // MARK: - Internal Digit Helpers

    private static func parse(_ value: String) -> Parsed? {
        var s = Substring(value)
        var negative = false
        if s.first == "-" {
            negative = true
            s = s.dropFirst()
        }
        let pieces = s.split(separator: ".", maxSplits: 1, omittingEmptySubsequences: false)
        let whole = String(pieces.first ?? "")
        let fraction = pieces.count > 1 ? String(pieces[1]) : ""
        let isDigits: (String) -> Bool = { !$0.isEmpty && $0.allSatisfy { $0 >= "0" && $0 <= "9" } }
        guard isDigits(whole), whole == "0" || whole.first != "0" else { return nil }
        if pieces.count > 1 && !isDigits(fraction) { return nil }
        return Parsed(negative: negative, whole: whole, fraction: fraction)
    }

    private static func isZeroDigits(_ s: String) -> Bool {
        s.allSatisfy { $0 == "0" }
    }

    private static func stripLeadingZeros(_ s: String) -> String {
        let trimmed = s.drop(while: { $0 == "0" })
        return trimmed.isEmpty ? "0" : String(trimmed)
    }

    private static func formatScaled(digits: String, scale: Int, negative: Bool) -> String {
        let clean = stripLeadingZeros(digits)
        if clean == "0" { return "0" }
        if scale == 0 {
            return negative ? "-\(clean)" : clean
        }
        let padded = String(repeating: "0", count: max(0, scale + 1 - clean.count)) + clean
        let whole = String(padded.prefix(padded.count - scale))
        var fraction = String(padded.suffix(scale))
        while fraction.last == "0" { fraction.removeLast() }
        let out = fraction.isEmpty ? whole : "\(whole).\(fraction)"
        return negative && out != "0" ? "-\(out)" : out
    }

    private static func compareUnsigned(_ a: String, _ b: String) -> Int {
        let x = stripLeadingZeros(a)
        let y = stripLeadingZeros(b)
        if x.count != y.count { return x.count < y.count ? -1 : 1 }
        return x == y ? 0 : (x < y ? -1 : 1)
    }

    private static func addUnsigned(_ a: String, _ b: String) -> String {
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
        return stripLeadingZeros(out.reversed().map(String.init).joined())
    }

    private static func subtractUnsigned(_ a: String, _ b: String) -> String {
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
        return stripLeadingZeros(out.reversed().map(String.init).joined())
    }

    private static func multiplyUnsigned(_ a: String, _ b: String) -> String {
        let x = Array(a.reversed()).map { $0.wholeNumberValue ?? 0 }
        let y = Array(b.reversed()).map { $0.wholeNumberValue ?? 0 }
        var acc = Array(repeating: 0, count: x.count + y.count)
        for i in 0..<x.count {
            for j in 0..<y.count {
                acc[i + j] += x[i] * y[j]
            }
        }
        var carry = 0
        for i in 0..<acc.count {
            let sum = acc[i] + carry
            acc[i] = sum % 10
            carry = sum / 10
        }
        return stripLeadingZeros(acc.reversed().map(String.init).joined())
    }

    /// Long division for arbitrary-length base-10 non-negative integer strings.
    private static func divModUnsigned(_ dividend: String, _ divisor: String) -> (quotient: String, remainder: String) {
        let d = stripLeadingZeros(divisor)
        let n = stripLeadingZeros(dividend)
        if compareUnsigned(n, d) < 0 {
            return ("0", n)
        }
        var multiples: [String] = ["0"]
        var running = "0"
        for _ in 1...9 {
            running = addUnsigned(running, d)
            multiples.append(running)
        }

        var rem = "0"
        var qChars: [Character] = []
        qChars.reserveCapacity(n.count)
        for ch in n {
            rem = rem == "0" ? String(ch) : rem + String(ch)
            var digit = 0
            for k in stride(from: 9, through: 1, by: -1) {
                if compareUnsigned(rem, multiples[k]) >= 0 {
                    digit = k
                    rem = subtractUnsigned(rem, multiples[k])
                    break
                }
            }
            qChars.append(Character(String(digit)))
        }
        return (stripLeadingZeros(String(qChars)), stripLeadingZeros(rem))
    }
}
