import ChainCore
import Foundation
@testable import OpenSquadron
import XCTest

enum MarketFixture {
    static func position(
        _ account: String = PositionWire.solUSDC, market: String = "SOL", side: Side = .short,
        venue: VenueId = .jupiter, fees: String? = "1", net: String? = "22", mark: String = "97",
        pending: Settlement? = nil, collateral: String? = nil
    ) throws -> PerpPosition {
        let long = side == .long
        return try PerpPosition(
            venue: venue, symbol: market, side: side, account: Address(account), owner: Address(PositionWire.vault),
            sizeBase: Exact(long ? "0.5" : "1"), notionalUsd: Exact(long ? "50" : "100"),
            entryPrice: Exact("100"), markPrice: Exact(mark),
            collateralUsd: Exact(long ? "10" : "20"), unrealizedPnlUsd: Exact(long ? "-1.5" : "3"),
            liquidationPrice: Exact(long ? "81" : "119"), leverage: Exact("5"), health: Exact("1.15"),
            pending: pending, collateralMint: collateral.map { try Address($0) },
            accruedFeesUsd: fees.map { try Exact($0) }, closeFeeUsd: Exact("0.9"), equityUsd: net.map { try Exact($0) }
        )
    }

    static func book(_ positions: [PerpPosition], proposals: [ProposalView] = []) throws -> VenueBook {
        try VenueBook(
            multisig: PositionWire.squad, positions: positions, owners: [PositionWire.vault: 0],
            proposals: proposals, times: VenueTimes(receivedAt: 100_000, read: "99000", mark: "95000")
        )
    }

    static func close(
        index: String, account: String = PositionWire.solUSDC, market: String = "SOL", side: Side = .short,
        status: ProposalStatus = .executed, stale: Bool = false
    ) throws -> ProposalView {
        let vault = try Address(PositionWire.vault)
        return try ProposalView(
            multisig: Address(PositionWire.squad), index: U64(index), kind: .vault, status: status,
            stale: stale, statusAt: 99_000, threshold: 2, rejectCutoff: 1, approved: [], rejected: [], cancelled: [],
            creator: vault, vaultIndex: 0, actions: [.perpClose(.init(
                venue: .jupiter, market: market, side: side, limitPrice: Exact("99"),
                settle: .keeper, account: Address(account)
            ))], flags: [], read: VerifiedRead(accounts: [], endpoints: [], match: true),
            pdas: ProposalViewPdas(transaction: vault, proposal: vault)
        )
    }
}

final class VenueBookTests: XCTestCase {
    func testJupiterAddressesMatchIndependentSolanaSDKInAllNineMarkets() throws {
        for (symbol, long, short, alternate) in [
            ("SOL", PositionWire.solSOL, PositionWire.solUSDC, PositionWire.solUSDT),
            ("BTC", PositionWire.btcBTC, PositionWire.btcUSDC, PositionWire.btcUSDT),
            ("ETH", PositionWire.ethETH, PositionWire.ethUSDC, PositionWire.ethUSDT)
        ] {
            XCTAssertEqual(try JupiterHolding.collateral(
                MarketFixture.position(long, market: symbol, side: .long)
            ), symbol)
            XCTAssertEqual(try JupiterHolding.collateral(MarketFixture.position(short, market: symbol)), "USDC")
            XCTAssertEqual(try JupiterHolding.collateral(MarketFixture.position(alternate, market: symbol)), "USDT")
        }
    }

    func testWrongVaultMarketSideDuplicateMintMarkAndUnsupportedVenueFailClosed() throws {
        let row = try MarketFixture.position()
        XCTAssertThrowsError(try VenueBook(
            multisig: PositionWire.squad, positions: [row], owners: [PositionWire.vault: 1],
            proposals: [], times: nil
        ))
        XCTAssertThrowsError(try MarketFixture.book([row, row]))
        for bad in try [
            MarketFixture.position(market: "BTC"), MarketFixture.position(side: .long),
            MarketFixture.position(venue: .phoenix), MarketFixture.position(venue: .percolator),
            MarketFixture.position(mark: "0"), MarketFixture.position(net: "23"),
            MarketFixture.position(fees: "-1"), MarketFixture.position(collateral: SwapAsset.usdt.mint)
        ] {
            XCTAssertThrowsError(try MarketFixture.book([bad]))
        }
    }

}
