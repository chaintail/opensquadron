import Foundation

/// A position link may choose which PDA to look up. It cannot supply size,
/// prices, fees or token accounts. Opening is limited to a new SOL short.
public struct JupiterTarget: Sendable, Equatable {
    public let multisig: String
    public let vaultIndex: UInt8
    public let vault, account: String
    public let opening: Bool
    let market: JupiterMarket
    public var symbol: String { market.symbol }
    public var side: Side { market.side }
    public var collateralUnit: String {
        side == .short ? "USDC" : (symbol == "SOL" ? "WSOL" : symbol)
    }

    public init(multisig: String, vaultIndex: UInt8, closing: PerpPosition? = nil) throws {
        try self.init(multisig: multisig, vaultIndex: vaultIndex,
                      market: JupiterMarket(symbol: closing?.symbol ?? "SOL", side: closing?.side ?? .short),
                      opening: closing == nil)
        if let row = closing {
            guard row.venue == .jupiter, row.owner.value == vault, row.account.value == account,
                  row.collateralMint == nil || row.collateralMint?.value == market.mint else {
                throw JupiterPositionError.unsupported
            }
            if let pending = row.pending {
                switch pending {
                case .filled, .failed, .refunded: break
                default: throw JupiterPositionError.waiting
                }
            }
        }
    }

    init(multisig: String, vaultIndex: UInt8, market: JupiterMarket, opening: Bool) throws {
        self.multisig = multisig
        self.vaultIndex = vaultIndex
        self.market = market
        self.opening = opening
        vault = try SquadsPda.vault(multisig: multisig, index: vaultIndex).address
        account = try market.position(vault).address
    }
}

public struct JupiterDesk: Sendable, Equatable {
    public let target: JupiterTarget
    public let tokenAccount: String
    public let vaultLamports, rawTokens: UInt64
    public let slot: UInt64
    public let endpoints: [String]
    public let timeLock: UInt32
    public let threshold: UInt16
    public let proposers: Set<String>
    let terms: JupiterTerms
    let position: JupiterHoldingState?
    let positionBytes: Data?
    let multisigBytes: Data
    let mintState: Data
    let tokenBytes: Data?
    public var collateralMint: String { target.market.mint }
    public var heldSOL: String { JupiterUnits(vaultLamports).text(9) }
    public var tokens: String { JupiterUnits(rawTokens).text(Int(target.market.collateralDecimals)) }
    public var mark: String { terms.mark.price.text() }
    public var collateralPrice: String { terms.collateralPrice.price.text() }
    public var sourceAt: Int64 { min(terms.mark.timestamp, terms.collateralPrice.timestamp) }
    public var observedAt: Int64 { terms.at }
    public var lifetime: Int64 { terms.lifetime }
    public var minimumInterestBps: UInt64 { terms.backing.minimumInterestBps }
    public var graceSeconds: UInt64 { terms.backing.graceSeconds }

    public func hasFreshMarks(now: Int64) -> Bool {
        do { try terms.mark.check(now); try terms.collateralPrice.check(now); return true }
        catch { return false }
    }

    public func plan(slippageBps: UInt16, ratio: UInt8 = 0, leverageSteps: UInt8 = 0) throws -> JupiterPlan {
        let economics: JupiterEconomics
        if target.opening {
            economics = try terms.hedge(held: vaultLamports, ratio: ratio, leverageSteps: leverageSteps)
        } else {
            guard let position, ratio == 0, leverageSteps == 0 else { throw JupiterPositionError.terms }
            economics = try terms.projection(position)
        }
        return try JupiterPlan(
            desk: self, economics: economics, ratio: ratio, leverageSteps: leverageSteps,
            slippageBps: slippageBps, limit: terms.limit(opening: target.opening, bps: slippageBps)
        )
    }

    func compare(_ previous: JupiterDesk) throws {
        guard target == previous.target, tokenAccount == previous.tokenAccount,
              vaultLamports == previous.vaultLamports, tokenBytes == previous.tokenBytes,
              mintState == previous.mintState, positionBytes == previous.positionBytes,
              multisigBytes == previous.multisigBytes, endpoints == previous.endpoints, slot >= previous.slot,
              lifetime == previous.lifetime, terms.mark.source == previous.terms.mark.source,
              terms.collateralPrice.source == previous.terms.collateralPrice.source,
              terms.mark.timestamp >= previous.terms.mark.timestamp,
              terms.collateralPrice.timestamp >= previous.terms.collateralPrice.timestamp,
              terms.underlying.leverage == previous.terms.underlying.leverage,
              minimumInterestBps == previous.minimumInterestBps, graceSeconds == previous.graceSeconds
        else { throw JupiterPositionError.changed }
    }
}

/// The mark is a sizing input. Only the absolute limit is enforceable at
/// keeper time. Rechecking must never move that limit or resize a proposal.
public struct JupiterPlan: Sendable, Equatable {
    public let desk: JupiterDesk
    public let economics: JupiterEconomics
    public let ratio, leverageSteps: UInt8
    public let slippageBps: UInt16
    let limit: JupiterUnits
    public var limitPrice: String { limit.text() }
    public var maximumPrice: Bool { !desk.target.opening && desk.target.side == .short }
    public var sufficientTokens: Bool { !desk.target.opening || JupiterUnits(desk.rawTokens) >= economics.margin }
    public var leverage: String { (JupiterUnits(UInt64(leverageSteps)) * 5).text(1) }

    public func isCurrent(now: Int64) -> Bool {
        now >= desk.observedAt && now - desk.observedAt <= 60_000
    }

    public func request(creator: String) throws -> JupiterProposalRequest {
        guard sufficientTokens else { throw JupiterPositionError.collateral }
        guard desk.proposers.contains(creator), try SquadsPda.isOnCurve(address: creator)
        else { throw VaultProposalError.member }
        return JupiterProposalRequest(creator: creator, plan: self)
    }

    func order(_ index: UInt64) throws -> JupiterRequest {
        try JupiterRequest(market: desk.target.market, vault: desk.target.vault, index: index,
                           entering: desk.target.opening, size: economics.size, margin: economics.margin, limit: limit)
    }

    func check(_ fresh: JupiterDesk, now: Int64) throws {
        try fresh.compare(desk)
        guard isCurrent(now: now), fresh.hasFreshMarks(now: now) else { throw JupiterPositionError.stale }
        let original = desk.terms.mark.price, mark = fresh.terms.mark.price
        let movement = max(mark, original).less(min(mark, original))
        guard movement * 10_000 <= original * JupiterUnits(UInt64(slippageBps)),
              maximumPrice ? mark <= limit : mark >= limit else { throw JupiterPositionError.band }
        if desk.target.opening {
            let t = fresh.terms
            guard t.underlying.increase, t.backing.increase, t.underlying.decrease, t.backing.decrease,
                  sufficientTokens, try t.capacity() >= economics.size,
                  try t.underlying.fee(economics.size, entering: true, time: t.time) <= economics.fee
            else { throw JupiterPositionError.changed }
        } else {
            guard let p = fresh.position, try fresh.terms.projection(p).fee <= economics.fee
            else { throw JupiterPositionError.changed }
        }
    }
}

public struct JupiterProposalRequest: Sendable, Equatable {
    public let creator: String
    public let plan: JupiterPlan
    public var multisig: String { plan.desk.target.multisig }
}
