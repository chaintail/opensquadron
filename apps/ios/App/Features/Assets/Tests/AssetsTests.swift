import ChainCore
@testable import OpenSquadron
import SwiftUI
import XCTest

final class AssetsTests: XCTestCase {
    func testTokenDisplayNeverHidesDustOrRoundsRawAmountsThroughAFloatingPointValue() {
        XCTAssertEqual(AssetsLogic.exactAmountText("1", decimals: 9, symbol: "SOL"), "0.000000001\(KitNumber.nbsp)SOL")
        XCTAssertEqual(AssetsLogic.exactAmountText("1", decimals: 6, symbol: "USDC"), "0.000001\(KitNumber.nbsp)USDC")
        XCTAssertEqual(
            AssetsLogic.exactAmountText("18446744073709551615", decimals: 9, symbol: "SOL"),
            "18,446,744,073.709551615\(KitNumber.nbsp)SOL"
        )
    }

    func testAssetsVaultOptionsAndHoldingsAggregation() throws {
        let projection = try XCTUnwrap(TreasuryDataStore.buildDebugProjection())
        let vaults = AssetsLogic.vaultOptions(from: projection.overview.snapshot)
        XCTAssertEqual(vaults.map(\.label), ["Operations", "Reserve"])

        let vault0 = AssetsLogic.holdings(balances: projection.overview.balances, selection: .vault(0))
        XCTAssertEqual(vault0.rows.count, 2)
        XCTAssertEqual(vault0.rows[0].symbol, "USDC")
        XCTAssertEqual(vault0.rows[0].amountText, "12,230.00\(KitNumber.nbsp)USDC")
        XCTAssertEqual(vault0.rows[0].valueText, "$12,230.00")
        XCTAssertEqual(vault0.rows[1].symbol, "SOL")
        XCTAssertEqual(vault0.rows[1].amountText, "7.0000\(KitNumber.nbsp)SOL")
        XCTAssertEqual(vault0.rows[1].valueText, "$967.40")
        XCTAssertEqual(vault0.totalText, "$13,197.40")

        // All vaults combines USDC across Vault 0 and Vault 1 using exact raw integer string sum.
        let allVaults = AssetsLogic.holdings(balances: projection.overview.balances, selection: .all)
        XCTAssertEqual(allVaults.rows.count, 2)
        XCTAssertEqual(allVaults.rows[0].amountText, "15,230.00\(KitNumber.nbsp)USDC")
        XCTAssertEqual(allVaults.rows[0].valueText, "$15,230.00")
        XCTAssertEqual(allVaults.totalText, "$16,197.40")
    }

    func testAssetsUnpricedSubCentAndLiquidityAdjusted() throws {
        let projection = try XCTUnwrap(TreasuryDataStore.buildDebugProjection())
        let owner = projection.overview.snapshot.vaults[0].address
        let holder = ValuedBalanceHolder(rawValue: "vault")!
        let unpricedMint = AssetMint(rawValue: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263")!
        let longTailMint = AssetMint(rawValue: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN")!

        let longTailReading = ReadingExact(
            value: Exact(rawValue: "0.00042")!,
            source: .coingecko,
            observedAt: projection.overview.observedAt,
            sourceAt: projection.overview.observedAt,
            stale: false
        )
        let extra: [ValuedBalance] = [
            ValuedBalance(
                holder: holder,
                vaultIndex: 0,
                owner: owner,
                asset: AssetRef(mint: unpricedMint, symbol: "BONK", decimals: 5),
                amount: U64(rawValue: "500000000")!,
                price: nil,
                valueUsd: nil
            ),
            ValuedBalance(
                holder: holder,
                vaultIndex: 0,
                owner: owner,
                asset: AssetRef(mint: longTailMint, symbol: "LONG", decimals: 6),
                amount: U64(rawValue: "100000000000")!,
                price: longTailReading,
                valueUsd: Exact(rawValue: "42.00")!,
                liquidityAdjustedUsd: Exact(rawValue: "39.80")!
            ),
        ]

        let held = AssetsLogic.holdings(balances: projection.overview.balances + extra, selection: .vault(0))
        XCTAssertEqual(held.rows.last?.symbol, "BONK")
        XCTAssertEqual(held.rows.last?.valueText, "—")
        XCTAssertEqual(held.rows.last?.shareText, "—")
        XCTAssertNil(held.rows.last?.priceText)
        XCTAssertEqual(held.totalText, "—")
        XCTAssertTrue(held.rows.allSatisfy { $0.share == nil })

        let longTail = try XCTUnwrap(held.rows.first { $0.symbol == "LONG" })
        XCTAssertEqual(longTail.priceText, "$0.00042")
        XCTAssertEqual(longTail.liquidityAdjustedText, "$39.80")
    }

    func testAssetsVenueRowsAndAddressGroups() throws {
        let projection = try XCTUnwrap(TreasuryDataStore.buildDebugProjection())
        let allVenues = AssetsLogic.venueRows(
            balances: projection.overview.balances,
            positions: projection.positions,
            snapshot: projection.overview.snapshot,
            selection: .all
        )
        XCTAssertEqual(allVenues.rows.count, 2)
        XCTAssertEqual(allVenues.rows[0].name, "Jupiter Perps")
        XCTAssertEqual(allVenues.rows[0].equityText, "$385.05")
        XCTAssertEqual(allVenues.rows[0].pnlText, "+$15.05")
        XCTAssertFalse(allVenues.rows[0].isExperimental)

        XCTAssertEqual(allVenues.rows[1].name, "Percolator")
        XCTAssertEqual(allVenues.rows[1].equityText, "$4.98")
        XCTAssertEqual(allVenues.rows[1].pnlText, "\(KitNumber.minus)$0.02")
        XCTAssertTrue(allVenues.rows[1].isExperimental)
        XCTAssertEqual(allVenues.totalText, "$390.03")

        let groups = AssetsLogic.addressGroups("B2wZWpHvpAuEioYqaYx1LKEnpipNKxuUzZdSrH7vHfFL")
        XCTAssertEqual(groups.first, "B2wZ")
        XCTAssertEqual(groups.joined(), "B2wZWpHvpAuEioYqaYx1LKEnpipNKxuUzZdSrH7vHfFL")
    }

    // MARK: - S06 Simulator Snapshot Renders

    @MainActor
    func testAssetsSnapshotRenders() throws {
        let projection = try XCTUnwrap(TreasuryDataStore.buildDebugProjection())

        let defaultStore = TreasuryDataStore(
            overview: projection.overview,
            proposals: projection.proposals,
            healthFindings: projection.health,
            positions: projection.positions,
            solPrice: projection.solPrice,
            isLoading: false,
            hasError: false,
            referenceNowMs: projection.nowMs,
            loadDebugBundle: false
        )

        let defaultView = NavigationStack {
            AssetsScreen(data: defaultStore, initialSelection: .vault(0))
                .navigationTitle("Assets")
                .navigationBarTitleDisplayMode(.inline)
        }
        try I05TestHelper.capture(defaultView, name: "s06-default-light", dark: false)
        try I05TestHelper.capture(defaultView, name: "s06-default-dark", dark: true)
        try I05TestHelper.capture(defaultView, name: "s06-narrow-375-light", width: 375, height: 667, dark: false)
        try I05TestHelper.capture(defaultView, name: "s06-xxxl-light", dark: false, typeSize: .xxxLarge)

        let allView = NavigationStack {
            AssetsScreen(data: defaultStore, initialSelection: .all)
                .navigationTitle("Assets")
                .navigationBarTitleDisplayMode(.inline)
        }
        try I05TestHelper.capture(allView, name: "s06-all-vaults-light")

        // Unpriced + stale reading state
        let owner = projection.overview.snapshot.vaults[0].address
        let holder = ValuedBalanceHolder(rawValue: "vault")!
        let unpricedMint = AssetMint(rawValue: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263")!
        let unpricedBalance = ValuedBalance(
            holder: holder,
            vaultIndex: 0,
            owner: owner,
            asset: AssetRef(mint: unpricedMint, symbol: "BONK", decimals: 5),
            amount: U64(rawValue: "500000000")!,
            price: nil,
            valueUsd: nil
        )
        let unpricedOverview = SquadronOverview(
            snapshot: projection.overview.snapshot,
            balances: projection.overview.balances + [unpricedBalance],
            navUsd: projection.overview.navUsd,
            liquidReservesUsd: projection.overview.liquidReservesUsd,
            exposure: projection.overview.exposure,
            pendingCount: projection.overview.pendingCount,
            observedAt: projection.overview.observedAt
        )
        let staleStore = TreasuryDataStore(
            overview: unpricedOverview,
            proposals: [],
            healthFindings: [],
            positions: projection.positions,
            solPrice: projection.solPrice,
            isLoading: false,
            hasError: false,
            referenceNowMs: projection.overview.observedAt + 140_000,
            loadDebugBundle: false
        )
        try I05TestHelper.capture(
            NavigationStack { AssetsScreen(data: staleStore, initialSelection: .vault(0)).navigationTitle("Assets").navigationBarTitleDisplayMode(.inline) },
            name: "s06-unpriced-stale-light"
        )

        // Empty vault
        let emptyOverview = SquadronOverview(
            snapshot: projection.overview.snapshot,
            balances: [],
            navUsd: Exact(rawValue: "0")!,
            liquidReservesUsd: Exact(rawValue: "0")!,
            exposure: [],
            pendingCount: 0,
            observedAt: projection.overview.observedAt
        )
        let emptyStore = TreasuryDataStore(
            overview: emptyOverview,
            proposals: [],
            healthFindings: [],
            positions: [],
            solPrice: projection.solPrice,
            isLoading: false,
            hasError: false,
            referenceNowMs: projection.nowMs,
            loadDebugBundle: false
        )
        try I05TestHelper.capture(
            NavigationStack { AssetsScreen(data: emptyStore, initialSelection: .vault(0)).navigationTitle("Assets").navigationBarTitleDisplayMode(.inline) },
            name: "s06-empty-light"
        )

        // Loading skeleton
        let loadingStore = TreasuryDataStore(isLoading: true, loadDebugBundle: false)
        try I05TestHelper.capture(
            NavigationStack { AssetsScreen(data: loadingStore).navigationTitle("Assets").navigationBarTitleDisplayMode(.inline) },
            name: "s06-loading-light"
        )

        // Error state
        let errorStore = TreasuryDataStore(isLoading: false, hasError: true, loadDebugBundle: false)
        try I05TestHelper.capture(
            NavigationStack { AssetsScreen(data: errorStore).navigationTitle("Assets").navigationBarTitleDisplayMode(.inline) },
            name: "s06-error-light"
        )

        // Receive sheet (Light + Dark)
        let vaults = AssetsLogic.vaultOptions(from: projection.overview.snapshot)
        let receiveSheet = ReceiveSheet(vaults: vaults, initialVaultIndex: 0, onClose: {})
        try I05TestHelper.capture(receiveSheet, name: "s06-receive-light", dark: false)
        try I05TestHelper.capture(receiveSheet, name: "s06-receive-dark", dark: true)

        // Long amount on 375 pt narrow screen
        let longBalance = ValuedBalance(
            holder: holder,
            vaultIndex: 0,
            owner: owner,
            asset: AssetRef(mint: AssetMint(rawValue: "SOL")!, symbol: "SOL", decimals: 9),
            amount: U64(rawValue: "1234567891200000")!,
            price: projection.solPrice,
            valueUsd: Exact(rawValue: "170617282.56")!
        )
        let longOverview = SquadronOverview(
            snapshot: projection.overview.snapshot,
            balances: [longBalance],
            navUsd: Exact(rawValue: "170617282.56")!,
            liquidReservesUsd: Exact(rawValue: "170617282.56")!,
            exposure: [],
            pendingCount: 0,
            observedAt: projection.overview.observedAt
        )
        let longStore = TreasuryDataStore(
            overview: longOverview,
            proposals: [],
            healthFindings: [],
            positions: [],
            solPrice: projection.solPrice,
            isLoading: false,
            hasError: false,
            referenceNowMs: projection.nowMs,
            loadDebugBundle: false
        )
        try I05TestHelper.capture(
            NavigationStack { AssetsScreen(data: longStore, initialSelection: .vault(0)).navigationTitle("Assets").navigationBarTitleDisplayMode(.inline) },
            name: "s06-long-375-light",
            width: 375,
            height: 667,
            dark: false
        )
    }
}
