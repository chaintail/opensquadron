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

}
