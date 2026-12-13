import Foundation

extension JupiterCustody {
    /// Per-hour funding in billionths. Jupiter rounds locked debt and each
    /// utilization tier upward, then floors the annual-to-hourly conversion.
    func hourly() throws -> JupiterUnits {
        let scale: JupiterUnits = 1_000_000_000
        let borrowed = try debt.less(accrued).divided(by: scale, .ceil)
        let available = owned + borrowed
        let used = locked + borrowed
        if rate > 0 {
            guard used > 0, available > 0 else { return 0 }
            let perHour = try (rate * scale).divided(by: 100_000, .floor)
            return try (used * perHour).divided(by: available, .ceil)
        }
        guard target > 0, target < scale, targetRate >= minRate else { throw JupiterPositionError.market }
        let u = try available > 0 ? (used * scale).divided(by: available, .floor) : 0
        let annual: JupiterUnits
        if u <= target {
            annual = try minRate + (targetRate.less(minRate) * u).divided(by: target, .ceil)
        } else {
            annual = try targetRate + (maxRate.less(targetRate) * u.less(target)).divided(by: scale.less(target), .ceil)
        }
        return try (annual * scale).divided(by: 87_600_000, .floor)
    }

    func accruedBorrow(_ position: JupiterHoldingState, time: Int64) throws -> JupiterUnits {
        guard time >= lastUpdate, cumulative >= position.interest else { throw JupiterPositionError.market }
        let elapsed = JupiterUnits(UInt64(time - lastUpdate))
        let extra = try owned > 0 ? (hourly() * elapsed).divided(by: 3_600, .ceil) : 0
        let delta = cumulative.less(position.interest) + extra
        return try (delta * position.size).divided(by: 1_000_000_000, .ceil)
    }

    private func linear(_ size: JupiterUnits) throws -> JupiterUnits {
        try impact == 0 ? 0 : (size * 10_000).divided(by: impact, .ceil)
    }

    /// Signed rolling one-minute interest. Keep positive and negative totals
    /// separate so a malicious i64 minimum cannot trap or wrap.
    private func imbalance(_ size: JupiterUnits, entering: Bool, time: Int64) throws -> JupiterUnits {
        guard updated <= time else { throw JupiterPositionError.market }
        if updated <= 0 || time - updated >= 60 { return size }
        var plus: JupiterUnits = entering ? size : 0
        var minus: JupiterUnits = entering ? 0 : size
        let now = Int(time % 60), last = Int(updated % 60)
        for (i, value) in interest.enumerated() {
            if now != last && (i - last + 60) % 60 > 0 && (i - last + 60) % 60 <= (now - last + 60) % 60 {
                continue
            }
            if value < 0 { minus = minus + JupiterUnits(value.magnitude) }
            else { plus = plus + JupiterUnits(value.magnitude) }
        }
        return max(plus, minus).less(min(plus, minus))
    }

    func fee(_ size: JupiterUnits, entering: Bool, time: Int64) throws -> JupiterUnits {
        var bps = try (entering ? opening : closing) + linear(size)
        let delta = try imbalance(size, entering: entering, time: time)
        if factor > 0, delta > threshold {
            let curve = try delta.powerCeil(over: threshold, bits: exponent)
            bps = try min(maxFee, bps + curve.divided(by: factor, .ceil))
        }
        guard bps <= 10_000 else { throw JupiterPositionError.market }
        return try (size * bps).divided(by: 10_000, .ceil)
    }

    func liquidation(size: JupiterUnits, price: JupiterUnits, margin: JupiterUnits,
                     delta: JupiterUnits, side: Side) throws -> JupiterUnits {
        let maintenance = try (size * 10_000).divided(by: leverage, .floor)
        let close = try (size * (closing + linear(size))).divided(by: 10_000, .floor)
        let debt = try (size * delta).divided(by: 1_000_000_000, .floor)
        let required = maintenance + close + debt
        let difference = max(required, margin).less(min(required, margin))
        let move = try (difference * price).divided(by: size, .floor)
        let above = side == .long ? required > margin : required <= margin
        return above ? price + move : price.less(move)
    }
}

/// A position and its mark must share a custody, oracle and vault. All
/// projections use USD6 except the exact USD price input to hedge sizing.
struct JupiterTerms: Sendable, Equatable {
    let market: JupiterMarket
    let lifetime: Int64
    let underlying: JupiterCustody
    let backing: JupiterCustody
    let mark: JupiterMark
    let collateralPrice: JupiterMark
    let at: Int64
    var time: Int64 { at / 1_000 }

    init(market: JupiterMarket, rows: [String: RpcAccountInfo], at: Int64) throws {
        self.market = market
        self.at = at
        lifetime = try JupiterWire.lifetime(rows[JupiterPerpsDecoder.pool])
        underlying = try JupiterCustody(rows[market.custody], key: market.custody,
                                        mint: market.marketMint, decimals: market.decimals)
        backing = try JupiterCustody(rows[market.collateral], key: market.collateral,
                                     mint: market.mint, decimals: market.collateralDecimals)
        mark = try JupiterMark(rows[underlying.oracle], custody: underlying, now: at)
        collateralPrice = try JupiterMark(rows[backing.oracle], custody: backing, now: at)
    }

    func capacity() throws -> JupiterUnits {
        let free = backing.owned.less(backing.locked)
        let liquidity = try (free * collateralPrice.price).divided(by: .scale(Int(backing.decimals)), .floor)
        return min(underlying.maxSize, underlying.shortCap.less(underlying.shorts), liquidity)
    }

    func limit(opening: Bool, bps: UInt16) throws -> JupiterUnits {
        guard bps <= (opening ? 50 : 100) else { throw JupiterPositionError.band }
        let buy = opening ? market.side == .long : market.side == .short
        let scale = JupiterUnits(UInt64(buy ? 10_000 + bps : 10_000 - bps))
        let price = try (mark.price * scale).divided(by: 10_000, buy ? .floor : .ceil)
        guard price > 0, price <= JupiterUnits(UInt64.max) else { throw JupiterPositionError.band }
        return price
    }

    func projection(_ position: JupiterHoldingState) throws -> JupiterEconomics {
        guard underlying.decrease, backing.decrease else { throw JupiterPositionError.market }
        guard position.size > 0, position.updated <= time else { throw JupiterPositionError.changed }
        let current = mark.price, entry = position.price
        let profitable = market.side == .long ? current > entry : current < entry
        let change = max(current, entry).less(min(current, entry))
        let delta = try (position.size * change).divided(by: entry, .floor)
        let gain: JupiterUnits = profitable ? delta : 0
        let loss: JupiterUnits = profitable ? 0 : delta
        let accrued = try backing.accruedBorrow(position, time: time)
        let fee = try underlying.fee(position.size, entering: false, time: time)
        let liq = try underlying.liquidation(
            size: position.size, price: entry, margin: position.margin,
            delta: backing.cumulative.less(position.interest), side: market.side
        )
        let size = try JupiterEconomics.base(size: position.size, price: entry)
        return try JupiterEconomics(
            entry: entry, base: size, size: position.size, margin: position.margin,
            positive: position.margin + gain, negative: loss + accrued, fee: fee, accrued: accrued,
            liquidation: liq, pnl: JupiterUnits.difference(gain, loss), hourly: backing.hourly()
        )
    }

    func hedge(held: UInt64, ratio: UInt8, leverageSteps: UInt8) throws -> JupiterEconomics {
        guard market.symbol == "SOL", market.side == .short else { throw JupiterPositionError.unsupported }
        guard underlying.increase, backing.increase, underlying.decrease, backing.decrease
        else { throw JupiterPositionError.market }
        guard (1...100).contains(ratio), (1...6).contains(leverageSteps) else { throw JupiterPositionError.terms }
        // 0.01 SOL, half-even. Preserve all oracle digits until the notional's
        // USD6 boundary. Never overshoot the selected vault's native exposure.
        let steps = try (JupiterUnits(held) * JupiterUnits(UInt64(ratio))).divided(by: 1_000_000_000, .halfEven)
        guard steps > 0, steps * 10_000_000 <= JupiterUnits(held) else { throw JupiterPositionError.exposure }
        let size = try (steps * mark.numerator).divided(by: mark.denominator * 100, .halfEven)
        let margin = try (size * 2).divided(by: JupiterUnits(UInt64(leverageSteps)) * 500_000, .ceil) * 500_000
        return try opening(size: size, margin: margin)
    }

    func opening(size: JupiterUnits, margin: JupiterUnits) throws -> JupiterEconomics {
        guard market.symbol == "SOL", market.side == .short else { throw JupiterPositionError.unsupported }
        guard underlying.increase, backing.increase, underlying.decrease, backing.decrease
        else { throw JupiterPositionError.market }
        guard size > 0, size <= (try capacity()) else { throw JupiterPositionError.liquidity }
        let fee = try underlying.fee(size, entering: true, time: time)
        let after = margin.less(fee)
        guard after > 0, after >= (try (size * 10_000).divided(by: underlying.leverage, .ceil))
        else { throw JupiterPositionError.collateral }
        let liq = try underlying.liquidation(size: size, price: mark.price, margin: after, delta: 0, side: .short)
        return try JupiterEconomics(
            entry: mark.price, base: JupiterEconomics.base(size: size, price: mark.price),
            size: size, margin: margin, positive: margin, negative: 0, fee: fee, accrued: 0,
            liquidation: liq, pnl: "0", hourly: backing.hourly()
        )
    }
}

public struct JupiterEconomics: Sendable, Equatable {
    let size, margin, fee: JupiterUnits
    public let entryPrice, sizeBase, notionalUSD, collateralUSD: String
    public let tradingFeeUSD, accruedUSD, pnlUSD, equityUSD, afterFeeUSD: String
    public let estimatedLiquidation, borrowingAPR, yearlyBorrowUSD: String

    static func base(size: JupiterUnits, price: JupiterUnits) throws -> String {
        try (size * .scale(18)).divided(by: price, .floor).text(18)
    }

    init(entry: JupiterUnits, base: String, size: JupiterUnits, margin: JupiterUnits,
         positive: JupiterUnits, negative: JupiterUnits, fee: JupiterUnits, accrued: JupiterUnits,
         liquidation: JupiterUnits, pnl: String, hourly: JupiterUnits) throws {
        self.size = size
        self.margin = margin
        self.fee = fee
        entryPrice = entry.text()
        sizeBase = base
        notionalUSD = size.text()
        collateralUSD = margin.text()
        tradingFeeUSD = fee.text()
        accruedUSD = accrued.text()
        pnlUSD = pnl
        equityUSD = JupiterUnits.difference(positive, negative)
        afterFeeUSD = JupiterUnits.difference(positive, negative + fee)
        estimatedLiquidation = liquidation.text()
        borrowingAPR = (hourly * 876_000).text(9)
        yearlyBorrowUSD = try (size * hourly * 8_760).divided(by: 1_000_000_000, .ceil).text()
    }
}
