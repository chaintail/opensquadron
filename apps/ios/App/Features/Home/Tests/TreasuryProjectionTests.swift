import ChainCore
import Foundation
@testable import OpenSquadron
import XCTest

final class TreasuryProjectionTests: XCTestCase {
    func testVenueSourceAgesStayDistinctAndNeverTrustFutureMarks() throws {
        let missing = try VenueTimes(receivedAt: 90_000, read: nil, mark: nil)
        XCTAssertNil(missing.markAt)
        XCTAssertNil(missing.readAt)
        let old = try VenueTimes(receivedAt: 90_000, read: "80000", mark: "10000")
        XCTAssertEqual(old.receivedAt, 90_000)
        XCTAssertEqual(old.readAt, 80_000)
        XCTAssertEqual(old.markAt, 10_000)
        for value in ["0", "-1", "90000.0", "090000", "95001", "80000, 82000", String(Int64.max)] {
            XCTAssertThrowsError(try VenueTimes(receivedAt: 90_000, read: value, mark: nil))
            XCTAssertThrowsError(try VenueTimes(receivedAt: 90_000, read: nil, mark: value))
        }
        XCTAssertThrowsError(try VenueTimes(receivedAt: 90_000, read: "70000", mark: "76000"))
    }

    @MainActor
    func testSpotFailurePreservesOnlyIndependentlyBoundVenueDataAndClearsAcrossSettings() async throws {
        let fixture = try XCTUnwrap(TreasuryDataStore.buildDebugProjection())
        let snapshot = fixture.overview.snapshot
        let address = try SquadsPda.vault(multisig: snapshot.multisig.value, index: 3).address
        let owner = try Address(address)
        let one = try Exact("1")
        let row = PerpPosition(
            venue: .jupiter, symbol: "SOL", side: .long, account: snapshot.createKey, owner: owner,
            sizeBase: one, notionalUsd: one, entryPrice: one, markPrice: one,
            collateralUsd: one, unrealizedPnlUsd: one, liquidationPrice: one, leverage: one, health: one
        )
        let times = try VenueTimes(receivedAt: 90_000, read: "80000", mark: "79000")
        let response = TreasuryRead.combining(
            chain: fixture.overview, proposals: fixture.proposals, serverConfigured: true,
            projection: nil, venue: TreasuryProjection(value: [row], times: times)
        )
        XCTAssertEqual(response.coverage, .serverUnavailable)
        XCTAssertEqual(response.overview, fixture.overview)
        XCTAssertEqual(response.positions, [row])
        XCTAssertEqual(response.positionVaults, [address: 3])
        XCTAssertEqual(response.venueTimes, times)
        XCTAssertNil(TreasuryRead.positionOwners([row, row], snapshot: snapshot, allowOtherVaults: true))

        let store = TreasuryDataStore(loadDebugBundle: false)
        let settings = AppSettings(serverUrl: "https://prices.example.org")
        await store.load(TreasuryTarget(snapshot.multisig.value, settings: settings)) { response }
        XCTAssertEqual(store.positionVaults[address], 3)
        XCTAssertEqual(store.venueTimes?.markAt, 79_000)
        XCTAssertFalse(store.venueDataUnavailable)
        await store.load(TreasuryTarget(snapshot.multisig.value, settings: AppSettings())) {
            throw URLError(.timedOut)
        }
        XCTAssertNil(store.venueTimes)
        XCTAssertTrue(store.positionVaults.isEmpty)
        XCTAssertTrue(store.positions.isEmpty)
    }

    func testPositionOutageCannotAppearAsAnEmptyPortfolio() throws {
        let chain = try XCTUnwrap(TreasuryDataStore.buildDebugProjection()).overview
        let missing = TreasuryRead.combining(
            chain: chain, proposals: [], serverConfigured: true, projection: nil, venue: nil
        )
        XCTAssertNil(missing.positions)
        XCTAssertNil(missing.venueTimes)
        let times = try VenueTimes(receivedAt: 90_000, read: nil, mark: nil)
        let empty = TreasuryRead.combining(
            chain: chain, proposals: [], serverConfigured: true, projection: nil,
            venue: TreasuryProjection(value: [], times: times)
        )
        XCTAssertEqual(empty.positions, [])
        XCTAssertEqual(empty.venueTimes, times)
    }
}
