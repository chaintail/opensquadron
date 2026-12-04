import Foundation

/// Ages, clock times, countdowns and keys, lifted from packages/ui-web `format/time.ts`.
/// Times are Unix milliseconds (`UnixMs` in the contracts). Number and unit never split.
public enum KitTime {
    private static let nbsp = KitNumber.nbsp

    /// "4 s", "3 min", "2 h", "5 d". Whole units, rounded down.
    public static func age(ms: Int64) -> String {
        let s = max(0, ms / 1000)
        if s < 60 { return "\(s)\(nbsp)s" }
        let m = s / 60
        if m < 60 { return "\(m)\(nbsp)min" }
        let h = m / 60
        if h < 48 { return "\(h)\(nbsp)h" }
        return "\(h / 24)\(nbsp)d"
    }

    private static let months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]

    /// "14:02" today, "3 Dec 14:02" on another day, "3 Dec 2025 14:02" in another year.
    public static func clock(at: Int64, now: Int64, timeZone: TimeZone = .current) -> String {
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = timeZone
        let units: Set<Calendar.Component> = [.year, .month, .day, .hour, .minute]
        let a = calendar.dateComponents(units, from: Date(timeIntervalSince1970: TimeInterval(at) / 1000))
        let n = calendar.dateComponents(units, from: Date(timeIntervalSince1970: TimeInterval(now) / 1000))
        let hm = "\(pad2(Int64(a.hour ?? 0))):\(pad2(Int64(a.minute ?? 0)))"
        if a.year == n.year && a.month == n.month && a.day == n.day { return hm }
        let month = months[max(0, min(11, (a.month ?? 1) - 1))]
        let day = "\(a.day ?? 0)\(nbsp)\(month)"
        return a.year == n.year ? "\(day)\(nbsp)\(hm)" : "\(day)\(nbsp)\(a.year ?? 0)\(nbsp)\(hm)"
    }

    /// "0:42", "12:05", "1:02:03". Seconds round up, so 0:00 shows only at the moment it unlocks.
    public static func countdown(ms: Int64) -> String {
        let total = max(0, (ms + 999) / 1000)
        let h = total / 3600
        let m = (total % 3600) / 60
        let s = total % 60
        let ss = pad2(s)
        return h > 0 ? "\(h):\(pad2(m)):\(ss)" : "\(m):\(ss)"
    }

    private static func pad2(_ n: Int64) -> String {
        n < 10 ? "0\(n)" : "\(n)"
    }

    /// "5Fq2…Wd8K": four and four.
    public static func shortKey(_ key: String) -> String {
        key.count <= 9 ? key : "\(key.prefix(4))…\(key.suffix(4))"
    }

    /// Unix milliseconds of a date.
    public static func unixMs(_ date: Date) -> Int64 {
        Int64((date.timeIntervalSince1970 * 1000).rounded(.down))
    }
}
