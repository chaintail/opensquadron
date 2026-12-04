package com.opensquadron.app.ui.kit

import java.math.BigDecimal
import java.math.BigInteger
import java.math.RoundingMode
import java.time.Instant
import java.time.ZoneId

/**
 * Display formats for money, token amounts, percentages, leverage, ages, clock times, countdowns,
 * keys and hashes. Lifted from `packages/ui-web/src/format`.
 *
 * Inputs are exact decimal strings (contract `Exact`) or raw integer strings (contract `U64`); no
 * value passes through a `Double`. Rounding to the display places is named at the call site. Signs use
 * the true minus (U+2212); a unit is joined to its number by a no-break space.
 */
object Fmt {
    const val MINUS = "−"
    const val NBSP = " "

    private val EXACT = Regex("^-?(0|[1-9][0-9]*)(\\.[0-9]+)?$")
    private val RAW = Regex("^(0|[1-9][0-9]*)$")

    private fun parse(value: String): BigDecimal {
        require(EXACT.matches(value)) { "Expected an exact decimal string, got $value" }
        return BigDecimal(value)
    }

    private fun places(n: Int): Int {
        require(n in 0..18) { "Display places must be an integer from 0 to 18" }
        return n
    }

    /** Compares two exact decimals: -1, 0 or 1. */
    fun compareExact(a: String, b: String): Int = parse(a).compareTo(parse(b)).coerceIn(-1, 1)

    /** Sign, grouped whole part and fraction digits of a value at a fixed number of places. */
    data class DecimalParts(val negative: Boolean, val zero: Boolean, val whole: String, val fraction: String)

    private fun group(digits: String): String {
        val sb = StringBuilder()
        digits.forEachIndexed { i, c ->
            if (i > 0 && (digits.length - i) % 3 == 0) sb.append(',')
            sb.append(c)
        }
        return sb.toString()
    }

    fun decimalParts(value: String, p: Int, rounding: Rounding): DecimalParts {
        val units = parse(value).setScale(places(p), rounding.mode).unscaledValue()
        val negative = units.signum() < 0
        val digits = units.abs().toString().padStart(p + 1, '0')
        val whole = digits.substring(0, digits.length - p).ifEmpty { "0" }
        val fraction = if (p == 0) "" else digits.substring(digits.length - p)
        return DecimalParts(negative, units.signum() == 0, group(whole), fraction)
    }

    private fun signOf(parts: DecimalParts, sign: SignStyle): String = when {
        parts.zero -> ""
        parts.negative -> MINUS
        sign == SignStyle.Always -> "+"
        else -> ""
    }

    private fun joined(parts: DecimalParts): String =
        if (parts.fraction.isEmpty()) parts.whole else "${parts.whole}.${parts.fraction}"

    /** "$319.53", "−$1.20", with [SignStyle.Always] "+$0.42". Two decimals. */
    fun usd(value: String, rounding: Rounding, sign: SignStyle = SignStyle.Negative): String {
        val parts = decimalParts(value, 2, rounding)
        return "${signOf(parts, sign)}$${joined(parts)}"
    }

    /** Parts for a hero figure: sign, "$", whole dollars and ".53" set apart. */
    data class UsdParts(val sign: String, val symbol: String, val whole: String, val cents: String)

    fun usdParts(value: String, rounding: Rounding, sign: SignStyle = SignStyle.Negative): UsdParts {
        val parts = decimalParts(value, 2, rounding)
        return UsdParts(signOf(parts, sign), "$", parts.whole, ".${parts.fraction}")
    }

    /** Display places for a token: SOL 4, USDC and USDT 2, others their mint decimals up to 6. */
    fun tokenPlaces(symbol: String, decimals: Int): Int = when (symbol) {
        "SOL" -> 4
        "USDC", "USDT" -> 2
        else -> decimals.coerceIn(0, 6)
    }

    /** "1.9976 SOL", "59.84 USDC". */
    fun tokenAmount(value: String, symbol: String, decimals: Int, rounding: Rounding, sign: SignStyle = SignStyle.Negative): String {
        val parts = decimalParts(value, tokenPlaces(symbol, decimals), rounding)
        return "${signOf(parts, sign)}${joined(parts)}$NBSP$symbol"
    }

    /** Exact decimal of a raw integer amount with the mint's decimals. */
    fun rawToExact(raw: String, decimals: Int): String {
        require(RAW.matches(raw)) { "Expected a raw integer string" }
        require(decimals in 0..255) { "Token decimals out of range" }
        if (decimals == 0) return raw
        val padded = raw.padStart(decimals + 1, '0')
        val whole = padded.substring(0, padded.length - decimals)
        val fraction = padded.substring(padded.length - decimals).trimEnd('0')
        return if (fraction.isEmpty()) whole else "$whole.$fraction"
    }

    /** "1.9976 SOL" from lamports or base units. */
    fun tokenFromRaw(raw: String, decimals: Int, symbol: String, rounding: Rounding): String =
        tokenAmount(rawToExact(raw, decimals), symbol, decimals, rounding)

    /** "50.1%", with [SignStyle.Always] "+2.4%" and "−0.8%". The value is already in percent. */
    fun percent(value: String, p: Int, rounding: Rounding, sign: SignStyle = SignStyle.Negative): String {
        val parts = decimalParts(value, p, rounding)
        return "${signOf(parts, sign)}${joined(parts)}%"
    }

    /** "2.99x". */
    fun leverage(value: String, rounding: Rounding): String = "${joined(decimalParts(value, 2, rounding))}x"

    private fun exactString(v: BigDecimal): String {
        val s = v.stripTrailingZeros()
        val plain = if (s.scale() < 0) s.setScale(0).toPlainString() else s.toPlainString()
        return if (plain == "-0") "0" else plain
    }

    /** Share of a part in a total, in percent at two places (truncated), capped at 100. Never a float. */
    fun shareOf(part: String, total: String): String {
        val a = parse(part)
        val b = parse(total)
        if (b.signum() <= 0 || a.signum() <= 0) return "0"
        val hundredths = a.multiply(BigDecimal(10000)).divide(b, 0, RoundingMode.DOWN).toBigInteger()
        val capped = hundredths.min(BigInteger.valueOf(10000))
        return exactString(BigDecimal(capped, 2))
    }

    /** Clamps a percent string to 0..100. */
    fun clampPercent(value: String): String = when {
        compareExact(value, "0") < 0 -> "0"
        compareExact(value, "100") > 0 -> "100"
        else -> value
    }

    /** Sum of exact decimals. */
    fun sumExact(values: List<String>): String = exactString(values.fold(BigDecimal.ZERO) { acc, v -> acc + parse(v) })

    /**
     * Position of a value between a low and a high as a fraction 0..1 with four places, for drawing.
     * The result is a screen coordinate ratio, not money.
     */
    fun ratioBetween(value: String, low: String, high: String): Float {
        val v = parse(value)
        val lo = parse(low)
        val span = parse(high) - lo
        if (span.signum() <= 0) return 0.5f
        val tenThousandths = (v - lo).multiply(BigDecimal(10000)).divide(span, 0, RoundingMode.DOWN)
        return tenThousandths.toInt() / 10000f
    }

    /** A percent string as a fraction 0..1 for drawing a bar; clamped. Screen geometry, not money. */
    fun fractionOfPercent(value: String): Float = ratioBetween(clampPercent(value), "0", "100")

    private val UNIT_GAP = Regex("(\\d)[ \\t]+(?=(?:[A-Z][A-Za-z]{0,11}|s|min|h|d)\\b)")

    /**
     * Joins every number to the unit after it with a no-break space, so a line never ends on
     * "46,180" and starts the next with "USDC". Units: a capitalised symbol (SOL, USDC, JitoSOL) or
     * s, min, h, d.
     */
    fun keepUnits(text: String): String = text.replace(UNIT_GAP, "$1$NBSP")

    // ---- time ----

    /** "4 s", "3 min", "2 h", "5 d". Whole units, rounded down. */
    fun age(ms: Long): String {
        val s = (ms / 1000).coerceAtLeast(0)
        if (s < 60) return "$s${NBSP}s"
        val m = s / 60
        if (m < 60) return "$m${NBSP}min"
        val h = m / 60
        if (h < 48) return "$h${NBSP}h"
        return "${h / 24}${NBSP}d"
    }

    private val MONTHS = listOf("Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec")

    /** "14:02" today, "3 Dec 14:02" on another day, "3 Dec 2025 14:02" in another year. */
    fun clock(atMs: Long, nowMs: Long, zone: ZoneId = ZoneId.systemDefault()): String {
        val a = Instant.ofEpochMilli(atMs).atZone(zone)
        val n = Instant.ofEpochMilli(nowMs).atZone(zone)
        val hm = "${a.hour.toString().padStart(2, '0')}:${a.minute.toString().padStart(2, '0')}"
        if (a.toLocalDate() == n.toLocalDate()) return hm
        val day = "${a.dayOfMonth}$NBSP${MONTHS[a.monthValue - 1]}"
        return if (a.year == n.year) "$day$NBSP$hm" else "$day$NBSP${a.year}$NBSP$hm"
    }

    /** "0:42", "12:05", "1:02:03". Seconds round up, so 0:00 shows only at the moment it unlocks. */
    fun countdown(ms: Long): String {
        val total = if (ms <= 0) 0 else (ms + 999) / 1000
        val h = total / 3600
        val m = (total % 3600) / 60
        val s = total % 60
        val ss = s.toString().padStart(2, '0')
        return if (h > 0) "$h:${m.toString().padStart(2, '0')}:$ss" else "$m:$ss"
    }

    // ---- keys and hashes ----

    /** "5Fq2…Wd8K": four and four. */
    fun shortKey(key: String): String = if (key.length <= 9) key else "${key.take(4)}…${key.takeLast(4)}"

    /** "9f2c41ab…7e10": eight and four, for policy and input hashes. */
    fun shortHash(hash: String): String = if (hash.length <= 13) hash else "${hash.take(8)}…${hash.takeLast(4)}"
}

/** The rounding to display places, named at every call site. */
enum class Rounding(internal val mode: RoundingMode) {
    TowardZero(RoundingMode.DOWN),
    AwayFromZero(RoundingMode.UP),
    Floor(RoundingMode.FLOOR),
    Ceil(RoundingMode.CEILING),
    HalfEven(RoundingMode.HALF_EVEN),
}

enum class SignStyle { Negative, Always }
