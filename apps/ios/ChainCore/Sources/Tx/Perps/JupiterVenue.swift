import Foundation

public enum JupiterPositionError: Error, LocalizedError, Equatable, Sendable {
    case unsupported, market, account, oracle, liquidity, exposure, collateral, terms
    case occupied, waiting, pending, discovery, changed, band, simulation, stale
    case direction, partial, batch, imported, size

    public var errorDescription: String? {
        switch self {
        case .unsupported: return "This route supports Jupiter SOL, BTC and ETH longs and USDC-backed shorts."
        case .market: return "Jupiter paused this action or its market configuration changed."
        case .account: return "The on-chain account, owner or token does not match this position."
        case .oracle: return "A Jupiter price is missing, too old or ahead of the current time. Refresh prices."
        case .liquidity: return "The planned size exceeds the position cap or available liquidity."
        case .exposure: return "Choose a smaller share of the SOL in this vault. The size step is 0.01 SOL."
        case .collateral: return "This vault needs enough USDC for the collateral and a separate SOL balance for rent."
        case .terms: return "These amounts or trading terms are outside the supported range."
        case .occupied: return "This vault already has a SOL position. Review it before planning another hedge."
        case .waiting: return "A Jupiter request is still on chain. Check for a keeper fill or refund before continuing."
        case .pending: return "A pending proposal already affects this position. Review proposals first."
        case .discovery: return "Both RPC providers must support matching program scans to check for outstanding requests."
        case .changed: return "The position, trading terms or balance changed. Refresh and review the new figures."
        case .band: return "The current price moved outside your chosen range. Refresh to set a new limit."
        case .simulation: return "The simulated request, escrow or rent did not match the expected changes."
        case .stale: return "The review expired. Refresh the market and check a new proposal."
        case .direction: return "This phone can verify a new SOL short backed by USDC. Other openings are view-only."
        case .partial: return "This phone can verify a full Jupiter close. A partial close is view-only."
        case .batch: return "A Jupiter request must be the only vault instruction and use its own accounts. Review this bundle on the web."
        case .imported: return "Open Positions to check the current vault, fees and price limit before proposing a Jupiter request."
        case .size: return "The requested hedge exceeds the vault’s SOL exposure or uses unsupported collateral or leverage."
        }
    }
}

/// The same immutable custody and mint pins as the portable decoder. Positions
/// with another owner or another collateral mint cannot alias this account.
struct JupiterMarket: Equatable, Sendable {
    let symbol: String
    let side: Side
    let custody: String
    let collateral: String
    let marketMint: String
    let mint: String
    var decimals: UInt8 { symbol == "SOL" ? 9 : 8 }
    var collateralDecimals: UInt8 { side == .short ? 6 : decimals }
    var tag: UInt8 { side == .short ? 2 : 1 }
    static let usdt = "4vkNeXiYEUizLdrpdPS1eC2mccyM4NUPRtERrk6ZETkk"
    static let stable = "DdwY1ELc9rRK7xNL3hTXabSFBmVrTPpfsUZSv2Y3LL1U"
    static let doves = "DoVEsk76QybCEHQGzkvYPWLQu9gzNoZZZt3TPiL597e"

    init(symbol: String, side: Side) throws {
        guard let market = JupiterPerpsDecoder.custodies[symbol],
              let token = JupiterPerpsDecoder.custodyMints[symbol] else { throw JupiterPositionError.unsupported }
        self.symbol = symbol
        self.side = side
        custody = market
        marketMint = token
        collateral = side == .long ? market : JupiterPerpsDecoder.usdcCustody
        mint = side == .long ? token : JupiterPerpsDecoder.usdcMint
    }

    static func pda(_ seeds: [Data]) throws -> DerivedAddress {
        try SquadsPda.findProgramAddress(seeds: seeds, programId: JupiterPerpsDecoder.programId)
    }

    func position(_ owner: String, usdt: Bool = false) throws -> DerivedAddress {
        try Self.pda([
            Data("position".utf8), Base58.decodePublicKey(owner), Base58.decodePublicKey(JupiterPerpsDecoder.pool),
            Base58.decodePublicKey(custody), Base58.decodePublicKey(usdt ? Self.usdt : collateral), Data([tag])
        ])
    }

    func exposureAccounts(_ owner: String) throws -> Set<String> {
        let long = try JupiterMarket(symbol: symbol, side: .long)
        let short = try JupiterMarket(symbol: symbol, side: .short)
        return try [long.position(owner).address, short.position(owner).address, short.position(owner, usdt: true).address]
    }
}

/// Offsets follow the on-chain IDL also used by packages/venue-jupiter/src/read/accounts.ts.
/// Each fixed layout checks the entire prefix before any fixed-width read.
struct JupiterWire {
    let bytes: Data

    init(_ row: RpcAccountInfo?, minimum: Int, discriminator: [UInt8],
         program: String = JupiterPerpsDecoder.programId) throws {
        guard let row, row.owner == program, !row.executable else { throw JupiterPositionError.account }
        bytes = try row.decodedData()
        guard bytes.count >= minimum, bytes.prefix(8).elementsEqual(discriminator) else { throw JupiterPositionError.account }
    }

    func number(_ start: Int, _ count: Int = 8) -> UInt64 {
        bytes[start..<(start + count)].reversed().reduce(0) { ($0 << 8) | UInt64($1) }
    }
    func int(_ start: Int) -> Int64 { Int64(bitPattern: number(start)) }
    func units(_ start: Int) -> JupiterUnits { JupiterUnits(number(start)) }
    func wide(_ start: Int) -> JupiterUnits {
        units(start) + units(start + 8) * (JupiterUnits(UInt64.max) + 1)
    }
    func key(_ start: Int) -> String { Base58.encode(bytes[start..<(start + 32)]) }

    static func lifetime(_ row: RpcAccountInfo?) throws -> Int64 {
        guard row?.address == JupiterPerpsDecoder.pool else { throw JupiterPositionError.account }
        let wire = try Self(row, minimum: 16, discriminator: [241,154,109,4,17,177,109,188])
        let length = Int(wire.number(8, 4))
        guard length <= 64, wire.bytes.count >= 16 + length else { throw JupiterPositionError.market }
        let n = Int(wire.number(12 + length, 4))
        let start = 16 + length
        guard n >= 6, n <= 32, wire.bytes.count >= start + 32 * n + 160 else { throw JupiterPositionError.market }
        let keys = Set((0..<n).map { wire.key(start + 32 * $0) })
        let required = Set(JupiterPerpsDecoder.custodies.values)
            .union([JupiterPerpsDecoder.usdcCustody, JupiterMarket.usdt, JupiterMarket.stable])
        let lifetime = wire.int(start + 32 * n + 152)
        guard keys.count == n, required.isSubset(of: keys), lifetime > 0 else { throw JupiterPositionError.market }
        return lifetime
    }
}

struct JupiterHoldingState: Equatable, Sendable {
    let opened: Int64
    let updated: Int64
    let price: JupiterUnits
    let size: JupiterUnits
    let margin: JupiterUnits
    let interest: JupiterUnits

    init(_ row: RpcAccountInfo, owner: String, market: JupiterMarket, usdt: Bool = false) throws {
        let reader = try JupiterWire(row, minimum: 210, discriminator: [170,188,143,228,122,64,247,208])
        let address = try market.position(owner, usdt: usdt)
        guard row.address == address.address, reader.bytes[209] == address.bump, reader.key(8) == owner,
              reader.key(40) == JupiterPerpsDecoder.pool, reader.key(72) == market.custody,
              reader.key(104) == (usdt ? JupiterMarket.usdt : market.collateral),
              reader.bytes[152] == market.tag, !usdt || market.side == .short else { throw JupiterPositionError.account }
        opened = reader.int(136)
        updated = reader.int(144)
        price = reader.units(153)
        size = reader.units(161)
        margin = reader.units(169)
        interest = reader.wide(185)
        guard opened >= 0, updated >= 0, size == 0 || (price > 0 && updated >= opened)
        else { throw JupiterPositionError.account }
    }
}

struct JupiterCustody: Sendable, Equatable {
    let asset: String
    let mint: String
    let oracle: String
    let decimals: UInt8
    let age: UInt64
    let impact, leverage, shortCap: JupiterUnits
    let increase, decrease: Bool
    let owned, locked, shorts, cumulative: JupiterUnits
    let lastUpdate: Int64
    let rate, opening, closing, maxSize: JupiterUnits
    let minRate, maxRate, targetRate, target: JupiterUnits
    let interest: [Int64]
    let updated: Int64
    let factor, threshold, maxFee: JupiterUnits
    let exponent: UInt32
    let debt, accrued: JupiterUnits
    let minimumInterestBps, graceSeconds: UInt64

    init(_ row: RpcAccountInfo?, key: String, mint: String, decimals: UInt8) throws {
        let r = try JupiterWire(row, minimum: 1_060, discriminator: [1,184,48,81,93,131,63,145])
        let stable = key == JupiterPerpsDecoder.usdcCustody
        guard row?.address == key, r.key(8) == JupiterPerpsDecoder.pool, r.key(40) == mint,
              r.bytes[104] == decimals, r.bytes[105] == (stable ? 1 : 0),
              r.bytes[199...205].allSatisfy({ $0 <= 1 }) else { throw JupiterPositionError.market }
        asset = key
        self.mint = mint
        self.decimals = decimals
        age = r.number(147, 4)
        impact = r.units(151)
        leverage = r.units(175)
        shortCap = r.units(191)
        increase = r.bytes[202] == 1
        decrease = r.bytes[203] == 1
        owned = r.units(222)
        locked = r.units(230)
        shorts = r.units(246)
        cumulative = r.wide(262)
        lastUpdate = r.int(278)
        rate = r.units(286)
        opening = r.units(296)
        closing = r.units(304)
        maxSize = r.units(312)
        minRate = r.units(352)
        maxRate = r.units(360)
        targetRate = r.units(368)
        target = r.units(376)
        oracle = r.key(384)
        interest = (0..<60).map { r.int(416 + 8 * $0) }
        updated = r.int(896)
        factor = r.units(904)
        exponent = UInt32(r.number(912, 4))
        threshold = r.units(916)
        maxFee = r.units(924)
        debt = r.wide(1004)
        accrued = r.wide(1020)
        minimumInterestBps = r.number(1044)
        graceSeconds = r.number(1052)
        guard age > 0, lastUpdate >= 0, opening <= 10_000, closing <= 10_000, maxFee <= 10_000
        else { throw JupiterPositionError.market }
    }
}

struct JupiterMark: Equatable, Sendable {
    let source: String
    let timestamp: Int64
    let lifetime: Int64
    let numerator, denominator: JupiterUnits
    let price: JupiterUnits

    init(_ row: RpcAccountInfo?, custody: JupiterCustody, now: Int64) throws {
        let feed = try JupiterWire(row, minimum: 202, discriminator: [112,249,139,217,215,208,249,54],
                                   program: JupiterMarket.doves)
        let expo = Int(Int8(bitPattern: feed.bytes[176]))
        let seconds = feed.int(177)
        guard row?.address == custody.oracle, feed.key(8) == custody.mint, (-18...6).contains(expo),
              seconds >= 0, seconds <= Int64.max / 1000 else { throw JupiterPositionError.oracle }
        source = custody.oracle
        timestamp = seconds * 1_000
        lifetime = Int64(min(custody.age, feed.number(185, 4), 60)) * 1_000
        numerator = feed.units(168) * JupiterUnits.scale(max(0, expo + 6))
        denominator = JupiterUnits.scale(max(0, -expo - 6))
        price = try numerator.divided(by: denominator, .floor)
        guard price > 0, price <= JupiterUnits(UInt64.max) else { throw JupiterPositionError.oracle }
        try check(now)
    }

    func check(_ now: Int64) throws {
        guard lifetime > 0, now >= timestamp, now - timestamp <= lifetime else { throw JupiterPositionError.oracle }
    }
}
