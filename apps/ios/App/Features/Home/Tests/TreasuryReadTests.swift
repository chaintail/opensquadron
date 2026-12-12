import ChainCore
@testable import OpenSquadron
import SwiftUI
import XCTest

final class TreasuryReadTests: XCTestCase {
    @MainActor
    func testLateReadCannotOverwriteAnotherSquadronOrRestoreArchivedData() async throws {
        let fixture = try XCTUnwrap(TreasuryDataStore.buildDebugProjection())
        let store = TreasuryDataStore(loadDebugBundle: false)
        let settings = AppSettings()
        let original = TreasuryTarget(fixture.overview.snapshot.multisig.value, settings: settings)
        let next = TreasuryTarget(fixture.overview.snapshot.createKey.value, settings: settings)
        let response = TreasuryRead(overview: fixture.overview, proposals: fixture.proposals, coverage: .valued)
        await store.load(original) { response }
        XCTAssertEqual(store.overview, fixture.overview)
        await store.load(original) {
            // Deterministically complete a new selection while the old read is outstanding.
            await store.load(next) {
                XCTAssertNil(store.overview)
                XCTAssertTrue(store.proposals.isEmpty)
                XCTAssertNil(store.solPrice)
                throw URLError(.notConnectedToInternet)
            }
            return response
        }
        XCTAssertEqual(store.target, next)
        XCTAssertNil(store.overview)
        XCTAssertTrue(store.hasError)
        XCTAssertFalse(store.isLoading)
        await store.load(original) {
            await store.activate(nil, settings: settings)
            return response
        }
        XCTAssertNil(store.target)
        XCTAssertNil(store.overview)
        XCTAssertFalse(store.isLoading)
        XCTAssertFalse(store.hasError)
    }

    @MainActor
    func testStaleReadRetainedOnlyForSameSelectionAndNeverOnDisagreement() async throws {
        let fixture = try XCTUnwrap(TreasuryDataStore.buildDebugProjection())
        let store = TreasuryDataStore(loadDebugBundle: false)
        let target = TreasuryTarget(fixture.overview.snapshot.multisig.value, settings: AppSettings())
        let response = TreasuryRead(overview: fixture.overview, proposals: fixture.proposals, coverage: .valued)
        await store.load(target) { response }
        await store.load(target) { throw URLError(.timedOut) }
        XCTAssertTrue(store.hasError)
        XCTAssertFalse(store.mismatch)
        XCTAssertEqual(store.overview, fixture.overview)
        await store.load(target) {
            throw VerificationMismatchError(read: RpcVerifiedRead(accounts: [], endpoints: [], match: false))
        }
        XCTAssertTrue(store.mismatch)
        XCTAssertNil(store.overview)
        XCTAssertTrue(store.proposals.isEmpty)
        await store.load(target) { response }
        XCTAssertFalse(store.mismatch)
        XCTAssertFalse(store.hasError)
        let changed = TreasuryTarget(target.multisig, settings: AppSettings(serverUrl: "https://values.example.org"))
        await store.load(changed) { throw URLError(.timedOut) }
        XCTAssertNil(store.overview)
    }

    @MainActor
    func testWrongAddressFailsClosed() async throws {
        let fixture = try XCTUnwrap(TreasuryDataStore.buildDebugProjection())
        let store = TreasuryDataStore(loadDebugBundle: false)
        let wrong = TreasuryTarget(fixture.overview.snapshot.createKey.value, settings: AppSettings())
        await store.load(wrong) {
            TreasuryRead(overview: fixture.overview, proposals: [], coverage: .valued)
        }
        XCTAssertNil(store.overview)
        XCTAssertTrue(store.mismatch)
        XCTAssertTrue(store.hasError)
    }

    func testServerCannotChooseReceiveAddressOrChangeAuthority() throws {
        let original = try XCTUnwrap(TreasuryDataStore.buildDebugProjection()).overview
        let snapshot = original.snapshot
        let vault = try Address(SquadsPda.vault(multisig: snapshot.multisig.value, index: 0).address)
        let valid = SquadronSnapshotVaultsItem(index: 0, address: vault)
        func make(_ vaults: [SquadronSnapshotVaultsItem], threshold: Int64) -> SquadronOverview {
            let head = SquadronSnapshot(
                multisig: snapshot.multisig, createKey: snapshot.createKey, configAuthority: snapshot.configAuthority,
                threshold: threshold, timeLockSec: snapshot.timeLockSec, transactionIndex: snapshot.transactionIndex,
                staleTransactionIndex: snapshot.staleTransactionIndex, rentCollector: snapshot.rentCollector,
                members: snapshot.members, vaults: vaults, spendingLimits: snapshot.spendingLimits, slot: snapshot.slot
            )
            return SquadronOverview(
                snapshot: head, balances: [], navUsd: original.navUsd, liquidReservesUsd: original.liquidReservesUsd,
                exposure: [], pendingCount: 0, observedAt: original.observedAt
            )
        }
        let chain = make([valid], threshold: 2)
        let forged = SquadronSnapshotVaultsItem(index: 0, address: snapshot.createKey)
        XCTAssertNil(TreasuryRead.merging(make([forged], threshold: 1), with: chain))
        XCTAssertNil(TreasuryRead.merging(make([valid, valid], threshold: 1), with: chain))
        let merged = try XCTUnwrap(TreasuryRead.merging(make([valid], threshold: 1), with: chain))
        XCTAssertEqual(merged.snapshot.threshold, 2)
        XCTAssertEqual(merged.snapshot.vaults.first?.address, vault)
    }

    @MainActor
    func testFirstRunAndNativeOnlySnapshots() async throws {
        let fixture = try XCTUnwrap(TreasuryDataStore.buildDebugProjection())
        let store = TreasuryDataStore(loadDebugBundle: false)
        let target = TreasuryTarget(fixture.overview.snapshot.multisig.value, settings: AppSettings())
        let native = try XCTUnwrap(fixture.overview.balances.first { $0.asset.mint.value == "SOL" })
        let sol = ValuedBalance(
            holder: native.holder, vaultIndex: native.vaultIndex, owner: native.owner, asset: native.asset,
            amount: try U64("1")
        )
        let overview = SquadronOverview(
            snapshot: fixture.overview.snapshot, balances: [sol], navUsd: try Exact("0"),
            liquidReservesUsd: try Exact("0"), exposure: [], pendingCount: 0, observedAt: fixture.overview.observedAt
        )
        await store.load(target) {
            TreasuryRead(overview: overview, proposals: [], coverage: .nativeOnly)
        }
        for dark in [false, true] {
            let name = dark ? "dark" : "light"
            try I05TestHelper.capture(
                NavigationStack { TreasuryWelcome(hasArchived: dark, open: { _ in }) },
                name: "s05-welcome-\(name)", width: 390, dark: dark, typeSize: dark ? .accessibility1 : .large
            )
            try I05TestHelper.capture(
                NavigationStack { HomeScreen(data: store) },
                name: "s05-native-\(name)", width: 390, dark: dark
            )
            try I05TestHelper.capture(
                NavigationStack { AssetsScreen(data: store) },
                name: "s06-unpriced-\(name)", width: 390, dark: dark
            )
        }
    }
}
