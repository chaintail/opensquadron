import ChainCore
import Foundation
@testable import OpenSquadron
import XCTest

final class RiskPortfolioTests: XCTestCase {
    private func holding(
        _ mint: String, raw: String, decimals: Int64, value: String?, unit: String?,
        at: Int64? = 95_000, stale: Bool = false, vault: Int64 = 0
    ) throws -> ValuedBalance {
        let reading = try unit.map {
            ReadingExact(value: try Exact($0), source: .pyth, observedAt: 99_000, sourceAt: at, stale: stale)
        }
        return try ValuedBalance(
            holder: XCTUnwrap(ValuedBalanceHolder(rawValue: "vault")), vaultIndex: vault,
            owner: Address(PositionWire.vault),
            asset: AssetRef(mint: AssetMint(mint), symbol: "USDC", decimals: decimals),
            amount: U64(raw), price: reading, valueUsd: value.map { try Exact($0) }
        )
    }

    private func overview(_ balances: [ValuedBalance]) throws -> SquadronOverview {
        let snapshot = try SquadronSnapshot(
            multisig: Address(PositionWire.squad), createKey: Address(PositionWire.vault), configAuthority: nil,
            threshold: 1, timeLockSec: 0, transactionIndex: U64("1"), staleTransactionIndex: U64("0"),
            rentCollector: nil, members: [], vaults: [.init(index: 0, address: Address(PositionWire.vault))],
            spendingLimits: [], slot: 10_000
        )
        return try SquadronOverview(
            snapshot: snapshot, balances: balances, navUsd: Exact("180.25"), liquidReservesUsd: Exact("50"),
            exposure: [], pendingCount: 0, observedAt: 100_000
        )
    }

    func testVaultAndFeeNetVenueEquityReconcileWithoutGrossNotionalOrClosingFee() throws {
        let venue = try MarketFixture.book([
            MarketFixture.position(), MarketFixture.position(
                PositionWire.solSOL, side: .long, fees: "0.25", net: "8.25"
            )
        ])
        let projected = try overview([
            holding("SOL", raw: "1000000000", decimals: 9, value: "100", unit: "100"),
            holding(SwapAsset.usdc.mint, raw: "50000000", decimals: 6, value: "50", unit: "1")
        ])
        let risk = try RiskPortfolio(overview: projected, venue: venue)
        XCTAssertEqual(risk.vaults, "150")
        XCTAssertEqual(risk.heldAtVenue, "30.25")
        XCTAssertEqual(risk.nav, "180.25")
        XCTAssertEqual(risk.reserves, "50")
        XCTAssertFalse(risk.differsFromOverview)
        let sol = try XCTUnwrap(risk.legs.first { $0.id == "SOL" })
        XCTAssertEqual(sol.spot, "100")
        XCTAssertEqual(sol.perp, "-50")
        XCTAssertEqual(sol.gross, "250")
        XCTAssertEqual(sol.net, "50")
        XCTAssertEqual(risk.stress.map(\.change), ["-10", "10"])
        XCTAssertEqual(risk.stress.map(\.total), ["170.25", "190.25"])
        XCTAssertEqual(risk.state(now: 101_000), .recent)
        XCTAssertEqual(risk.state(now: 156_000), .old)
        XCTAssertEqual(risk.runway("3"), "16.6")
        XCTAssertNil(risk.runway(nil))
        XCTAssertNil(risk.runway("0"))
    }

    func testMissingFeesOrSpotPricesNeverBecomeZero() throws {
        let venue = try MarketFixture.book([])
        for balance in try [
            holding("SOL", raw: "1000000000", decimals: 9, value: nil, unit: nil),
            holding("SOL", raw: "1000000000", decimals: 9, value: "0", unit: "0"),
            holding("SOL", raw: "1000000000", decimals: 9, value: "200", unit: "100"),
            holding("SOL", raw: "1000000", decimals: 6, value: "100", unit: "100"),
            holding("SOL", raw: "1000000000", decimals: 9, value: "100", unit: "100", vault: 1)
        ] {
            XCTAssertThrowsError(try RiskPortfolio(overview: overview([balance]), venue: venue))
        }
        let missing = try MarketFixture.book([MarketFixture.position(fees: nil, net: nil)])
        XCTAssertThrowsError(try RiskPortfolio(overview: overview([]), venue: missing)) {
            XCTAssertEqual($0 as? MarketIssue, .fees)
        }
        let zero = try RiskPortfolio(overview: overview([]), venue: venue)
        XCTAssertEqual(zero.nav, "0")
        XCTAssertNil(zero.leverage)
        XCTAssertNil(zero.margin)
        XCTAssertTrue(zero.stress.isEmpty)
    }

    func testMintIdentityTimeAndExactValuesAboveJavascriptPrecision() throws {
        let venue = try MarketFixture.book([])
        let unknownMint = PositionWire.solUSDC
        let raw = "9007199254740993"
        let priced = try holding(unknownMint, raw: raw, decimals: 0, value: raw, unit: "1", at: nil)
        let portfolio = try RiskPortfolio(overview: overview([priced]), venue: venue)
        XCTAssertEqual(portfolio.nav, raw)
        XCTAssertEqual(portfolio.reserves, "0")
        XCTAssertEqual(portfolio.legs.first?.id, unknownMint)
        XCTAssertEqual(portfolio.legs.first?.concentrated, true)
        XCTAssertEqual(portfolio.state(now: 100_000), .unknown)
        XCTAssertEqual(portfolio.stress.first?.change, "-1801439850948198.6")
        let old = try holding("SOL", raw: "1000000000", decimals: 9, value: "100", unit: "100", stale: true)
        XCTAssertEqual(try RiskPortfolio(overview: overview([old]), venue: venue).state(now: 100_000), .old)
    }

    func testNoOverstatedReservesWhenSpendingIsInvalidOrNegative() {
        XCTAssertEqual(RiskPortfolio.monthlySpend("10,50", separator: ","), "10.5")
        XCTAssertEqual(RiskPortfolio.monthlySpend("0", separator: "."), "0")
        for value in ["-1", "001", "1.005", "1e2", "0,2", "1000000000000", ""] {
            XCTAssertNil(RiskPortfolio.monthlySpend(value, separator: "."))
        }
    }

    @MainActor
    func testConfiguredServerOutageAndUnpricedHoldingsHaveDifferentCoverage() async throws {
        let head = try overview([])
        let target = TreasuryTarget(PositionWire.squad, settings: AppSettings(serverUrl: "https://values.example"))
        let store = TreasuryDataStore(loadDebugBundle: false)
        await store.load(target) {
            TreasuryRead(overview: head, proposals: [], coverage: .serverUnavailable, positions: [])
        }
        let source = try XCTUnwrap(MarketSource(data: store))
        let partial = await MarketSnapshot.read(source)
        XCTAssertEqual(try partial.venue.get().rows.count, 0)
        XCTAssertThrowsError(try partial.risk.get()) { XCTAssertEqual($0 as? MarketIssue, .incomplete) }
        await store.load(target) {
            TreasuryRead(overview: head, proposals: [], coverage: .valued, positions: nil)
        }
        let unavailable = await MarketSnapshot.read(try XCTUnwrap(MarketSource(data: store)))
        XCTAssertThrowsError(try unavailable.venue.get()) { XCTAssertEqual($0 as? MarketIssue, .unavailable) }
        XCTAssertThrowsError(try unavailable.risk.get())
        await store.load(target) {
            TreasuryRead(overview: head, proposals: [], coverage: .nativeOnly, positions: nil)
        }
        let unconfigured = await MarketSnapshot.read(try XCTUnwrap(MarketSource(data: store)))
        XCTAssertThrowsError(try unconfigured.venue.get()) { XCTAssertEqual($0 as? MarketIssue, .server) }
    }
}
