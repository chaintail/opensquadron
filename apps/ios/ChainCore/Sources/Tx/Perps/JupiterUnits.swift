import Foundation

/// Unsigned integer intermediates for the Jupiter equations. A u128 funding
/// index times USD6 and the 36 guard digits of the impact curve both exceed
/// UInt64. Only fixed-size account fields and bounded protocol scales enter here.
struct JupiterUnits: Comparable, Sendable, ExpressibleByIntegerLiteral {
    private static let base: UInt64 = 1_000_000_000
    private let digits: [UInt64] // Little-endian base 10^9. Zero has no limbs.
    static let zero: Self = 0

    private init(digits: [UInt64]) {
        var d = digits
        while d.last == 0 { d.removeLast() }
        self.digits = d
    }

    init(_ value: UInt64) {
        var n = value, limbs = [UInt64]()
        while n > 0 {
            limbs.append(n % Self.base)
            n /= Self.base
        }
        digits = limbs
    }

    init(integerLiteral value: UInt64) { self.init(value) }

    static func < (a: Self, b: Self) -> Bool {
        if a.digits.count != b.digits.count { return a.digits.count < b.digits.count }
        return a.digits.reversed().lexicographicallyPrecedes(b.digits.reversed())
    }

    private subscript(_ index: Int) -> UInt64 { index < digits.count ? digits[index] : 0 }

    static func + (a: Self, b: Self) -> Self {
        var out = [UInt64](), carry: UInt64 = 0
        for i in 0..<max(a.digits.count, b.digits.count) {
            let x = a[i] + b[i] + carry
            out.append(x % base)
            carry = x / base
        }
        if carry != 0 { out.append(carry) }
        return Self(digits: out)
    }

    /// Deliberate floor at zero, e.g. free liquidity after locks.
    func less(_ b: Self) -> Self {
        guard self > b else { return 0 }
        var out = [UInt64](), borrow: UInt64 = 0
        for i in digits.indices {
            let x = digits[i] + Self.base - b[i] - borrow
            out.append(x % Self.base)
            borrow = x < Self.base ? 1 : 0
        }
        return Self(digits: out)
    }

    static func * (a: Self, b: Self) -> Self {
        guard a != 0, b != 0 else { return 0 }
        var out = Array(repeating: UInt64(0), count: a.digits.count + b.digits.count)
        for i in a.digits.indices {
            var carry: UInt64 = 0
            for j in b.digits.indices {
                // Each multiply-add is strictly below base².
                let x = a[i] * b[j] + carry + out[i + j]
                out[i + j] = x % base
                carry = x / base
            }
            out[i + b.digits.count] = carry
        }
        return Self(digits: out)
    }

    enum Rounding { case floor, ceil, halfEven }

    func divided(by divisor: Self, _ rounding: Rounding) throws -> Self {
        guard divisor > 0 else { throw JupiterPositionError.terms }
        var out = Array(repeating: UInt64(0), count: digits.count)
        var remainder = Self.zero
        if divisor.digits.count == 1 {
            var r: UInt64 = 0
            for i in digits.indices.reversed() {
                let x = r * Self.base + digits[i]
                out[i] = x / divisor[0]
                r = x % divisor[0]
            }
            remainder = Self(r)
        } else if divisor.digits.last == 1, divisor.digits.dropLast().allSatisfy({ $0 == 0 }) {
            let drop = divisor.digits.count - 1
            out = Array(digits.dropFirst(drop))
            remainder = Self(digits: Array(digits.prefix(drop)))
        } else {
            for i in digits.indices.reversed() {
                remainder = Self(digits: [digits[i]] + remainder.digits)
                if remainder < divisor { continue }
                var low: UInt64 = 0, high = Self.base
                while high - low > 1 {
                    let mid = (low + high) / 2
                    if Self(mid) * divisor <= remainder { low = mid } else { high = mid }
                }
                out[i] = low
                remainder = remainder.less(Self(low) * divisor)
            }
        }
        let whole = Self(digits: out)
        switch rounding {
        case .floor: return whole
        case .ceil: return remainder == 0 ? whole : whole + 1
        case .halfEven:
            let twice = remainder + remainder
            return twice > divisor || (twice == divisor && whole[0] % 2 == 1) ? whole + 1 : whole
        }
    }

    static func scale(_ places: Int) -> Self {
        var top: UInt64 = 1
        for _ in 0..<(places % 9) { top *= 10 }
        return Self(digits: Array(repeating: 0, count: places / 9) + [top])
    }

    func wire() throws -> UInt64 {
        var value: UInt64 = 0
        for limb in digits.reversed() {
            guard value <= (UInt64.max - limb) / Self.base else { throw JupiterPositionError.terms }
            value = value * Self.base + limb
        }
        return value
    }

    func text(_ places: Int = 6) -> String {
        guard let last = digits.last else { return "0" }
        var raw = String(last)
        for digit in digits.dropLast().reversed() { raw += String(String(Self.base + digit).dropFirst()) }
        if places == 0 { return raw }
        if raw.count <= places { raw = String(repeating: "0", count: places + 1 - raw.count) + raw }
        let whole = String(raw.dropLast(places))
        var fraction = raw.suffix(places)
        while fraction.last == "0" { fraction.removeLast() }
        return fraction.isEmpty ? whole : whole + "." + String(fraction)
    }

    static func difference(_ a: Self, _ b: Self, places: Int = 6) -> String {
        a < b ? "-" + b.less(a).text(places) : a.less(b).text(places)
    }

    private func sqrtCeil() throws -> Self {
        guard self > 1 else { return self }
        var root = Self.scale((text(0).count + 1) / 2)
        while true {
            let next = try (root + divided(by: root, .floor)).divided(by: 2, .floor)
            if next >= root { return root * root == self ? root : root + 1 }
            root = next
        }
    }

    /// The exponent is a positive f32 wire setting. Decode its binary fraction
    /// directly and round every root and product upward at 36 decimal places.
    func powerCeil(over d: Self, bits: UInt32) throws -> Self {
        guard d > 0, self >= d, bits <= 0x4100_0000 else { throw JupiterPositionError.terms }
        if bits == 0 { return 1 }
        let exp = Int((bits >> 23) & 255)
        guard exp > 0 else { throw JupiterPositionError.terms }
        let numerator = UInt64((bits & 0x7f_ffff) | 0x80_0000)
        let shift = 150 - exp
        let scale = Self.scale(36)
        let base = try (self * scale).divided(by: d, .ceil)
        var result = scale, root = base
        let whole = shift < 64 ? numerator >> shift : 0
        for _ in 0..<whole { result = try (result * base).divided(by: scale, .ceil) }
        let last = numerator.trailingZeroBitCount
        if shift > last {
            for bit in stride(from: shift - 1, through: last, by: -1) {
                root = try (root * scale).sqrtCeil()
                if bit < 64 && numerator & (1 << bit) != 0 {
                    result = try (result * root).divided(by: scale, .ceil)
                }
            }
        }
        return try result.divided(by: scale, .ceil)
    }
}
