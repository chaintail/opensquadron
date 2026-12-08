import ChainCore
@testable import OpenSquadron
import SwiftUI
import XCTest

private struct FakeSquadronVerifier: SquadronPreviewVerifying {
    let previews: [String: SquadronPreview]

    func verify(multisig: String) async throws -> SquadronPreview {
        guard let preview = previews[multisig] else {
            throw AccountDecodeError.malformedData("Not a Squads multisig")
        }
        return preview
    }
}

final class SquadronsTests: XCTestCase {
    private let multisigA = "HSVRjSSZULGUDQ5T2MWno47VnNvdXZWp9hSrvUgnDN7a"
    private let multisigB = "4LJfXPQHiY2koXGY7MnNuBup1czAkFAcy15uQQooD18f"
    private let multisigC = "B2wZWpHvpAuEioYqaYx1LKEnpipNKxuUzZdSrH7vHfFL"

    func testSquadronBookLifecycle() {
        var book = SquadronBook.empty
        book = book.seeding(with: [multisigA])
        XCTAssertTrue(book.seeded)
        XCTAssertEqual(book.added, [multisigA])

        book = book.adding(multisigB)
        book = book.renaming(multisigA, to: "Operations")
        book = book.opening(multisigA)
        XCTAssertEqual(book.current, multisigA)
        XCTAssertEqual(book.names[multisigA], "Operations")

        let beforeArchive = book.roster(listed: [])
        XCTAssertEqual(beforeArchive.active, [multisigA, multisigB])
        XCTAssertEqual(beforeArchive.archived, [])

        book = book.archiving(multisigB)
        let afterArchive = book.roster(listed: [])
        XCTAssertEqual(afterArchive.active, [multisigA])
        XCTAssertEqual(afterArchive.archived, [multisigB])

        book = book.restoring(multisigB)
        XCTAssertEqual(book.roster(listed: []).active, [multisigA, multisigB])

        book = book.renaming(multisigA, to: "   ")
        XCTAssertNil(book.names[multisigA])
    }

    func testParseSquadronInputForms() {
        XCTAssertEqual(SquadronBook.parseInput(multisigA), multisigA)
        XCTAssertEqual(SquadronBook.parseInput("https://app.opensquadron.com/s/\(multisigA)"), multisigA)
        XCTAssertEqual(SquadronBook.parseInput("https://app.opensquadron.com/s/\(multisigA)/p/6"), multisigA)
        XCTAssertEqual(SquadronBook.parseInput("https://app.opensquadron.com/s/\(multisigA)/proposals/6"), multisigA)
        XCTAssertEqual(SquadronBook.parseInput("opensquadron://s/\(multisigA)"), multisigA)
        XCTAssertEqual(SquadronBook.parseInput("opensquadron://s/\(multisigA)/p/6"), multisigA)
        XCTAssertNil(SquadronBook.parseInput("https://app.opensquadron.com/not-a-route"))
        XCTAssertNil(SquadronBook.parseInput("invalid-address"))
    }

    func testInitialsAndHealthShapes() {
        XCTAssertEqual(SquadronBook.initials(name: "Treasury Ops", multisig: multisigA), "TO")
        XCTAssertEqual(SquadronBook.initials(name: "Operations", multisig: multisigA), "OP")
        XCTAssertEqual(SquadronBook.initials(name: nil, multisig: multisigA), "HS")

        XCTAssertEqual(SquadronHealth.ok.symbolName, "circle.fill")
        XCTAssertEqual(SquadronHealth.warn.symbolName, "square.fill")
        XCTAssertEqual(SquadronHealth.danger.symbolName, "diamond.fill")
    }

    @MainActor
    func testVerifiedPreviewRequiredBeforeAdding() async throws {
        let preview = SquadronPreview(multisig: multisigB, name: "Reserve", threshold: 2, memberCount: 3, vaultCount: 2)
        let store = SquadronsStore(
            defaults: I05TestHelper.makeEphemeralDefaults(),
            verifier: FakeSquadronVerifier(previews: [multisigB: preview]),
            initialBook: .empty,
            initialItems: [],
            initialLoadState: .idle
        )

        let verified = try await store.verifyPreview(multisig: multisigB)
        XCTAssertEqual(verified, preview)

        do {
            _ = try await store.verifyPreview(multisig: multisigC)
            XCTFail("Expected verification failure")
        } catch {
            // Expected refusal when account is not verified
        }
    }

    func testSquadronsFeatureRegistersAsHeaderAndSheet() {
        let layout = ShellLayout(features: ShellRegistry.features, webHost: ShellRegistry.webHost)
        XCTAssertTrue(ShellLayout.problems(layout.entries).isEmpty)
        XCTAssertNotNil(layout.header)
        XCTAssertEqual(layout.tabs.map(\.id), ["home", "assets", "proposals"])
    }

    // MARK: - S03 Simulator Snapshot Renders

    @MainActor
    func testSquadronsSnapshotRenders() throws {
        let items: [SquadronListItem] = [
            SquadronListItem(
                multisig: Address(rawValue: multisigA)!,
                name: "Operations",
                threshold: 2,
                memberCount: 3,
                navUsd: Exact(rawValue: "16587.429")!,
                pendingCount: 2,
                health: SquadronListItemHealth(rawValue: "ok")!
            ),
            SquadronListItem(
                multisig: Address(rawValue: multisigB)!,
                name: "Reserve desk",
                threshold: 3,
                memberCount: 5,
                navUsd: Exact(rawValue: "421000.00")!,
                pendingCount: 1,
                health: SquadronListItemHealth(rawValue: "warn")!
            ),
            SquadronListItem(
                multisig: Address(rawValue: multisigC)!,
                name: "Archive vault",
                threshold: 2,
                memberCount: 2,
                navUsd: Exact(rawValue: "0")!,
                pendingCount: 0,
                health: SquadronListItemHealth(rawValue: "ok")!
            ),
        ]

        let book = SquadronBook(
            seeded: true,
            added: [multisigA, multisigB, multisigC],
            archived: [multisigC],
            names: [:],
            current: multisigA
        )

        let defaultStore = SquadronsStore(
            defaults: I05TestHelper.makeEphemeralDefaults(),
            initialBook: book,
            initialItems: items,
            initialLoadState: .loaded
        )
        let identity = IdentityStore(
            defaults: I05TestHelper.makeEphemeralDefaults(),
            initialMode: .wallet(.phantom, "EZJDf8Rnm4bXgJvTLfwYWZvdfe6X3w46Xbx8Ghnbv7qL")
        )

        let defaultView = SquadronsScreen(store: defaultStore, identity: identity)
        try I05TestHelper.capture(defaultView, name: "s03-default-light", dark: false)
        try I05TestHelper.capture(defaultView, name: "s03-default-dark", dark: true)
        try I05TestHelper.capture(defaultView, name: "s03-narrow-375-light", width: 375, height: 667, dark: false)
        try I05TestHelper.capture(defaultView, name: "s03-xxxl-light", dark: false, typeSize: .xxxLarge)

        try I05TestHelper.capture(
            SquadronsScreen(store: defaultStore, identity: identity, initialArchivedExpanded: true),
            name: "s03-archived-light"
        )

        let emptyStore = SquadronsStore(
            defaults: I05TestHelper.makeEphemeralDefaults(),
            initialBook: SquadronBook(seeded: true),
            initialItems: [],
            initialLoadState: .loaded
        )
        try I05TestHelper.capture(SquadronsScreen(store: emptyStore, identity: identity), name: "s03-empty-light", dark: false)
        try I05TestHelper.capture(SquadronsScreen(store: emptyStore, identity: identity), name: "s03-empty-dark", dark: true)

        try I05TestHelper.capture(
            NavigationStack { AddSquadronView(store: defaultStore, canDiscover: true, initialMode: .menu) },
            name: "s03-add-menu-light"
        )

        let preview = SquadronPreview(multisig: multisigB, name: "Reserve desk", threshold: 3, memberCount: 5, vaultCount: 2)
        try I05TestHelper.capture(
            NavigationStack {
                AddSquadronView(
                    store: emptyStore,
                    canDiscover: true,
                    initialMode: .address,
                    initialInput: multisigB,
                    initialPreviewState: .loaded(preview)
                )
            },
            name: "s03-add-preview-light"
        )

        try I05TestHelper.capture(
            NavigationStack {
                AddSquadronView(
                    store: emptyStore,
                    canDiscover: true,
                    initialMode: .address,
                    initialInput: "not-a-multisig",
                    initialPreviewState: .invalid
                )
            },
            name: "s03-add-invalid-light"
        )

        let discoverStore = SquadronsStore(
            defaults: I05TestHelper.makeEphemeralDefaults(),
            initialBook: SquadronBook(seeded: true, added: [multisigA], current: multisigA),
            initialItems: items,
            initialLoadState: .loaded
        )
        try I05TestHelper.capture(
            NavigationStack {
                AddSquadronView(store: discoverStore, canDiscover: true, initialMode: .discover)
            },
            name: "s03-add-discover-light"
        )

        let qrSheet = SquadronQRSheet(
            name: "Operations",
            link: SquadronBook.link(webHost: "app.opensquadron.com", multisig: multisigA),
            onClose: {}
        )
        try I05TestHelper.capture(qrSheet, name: "s03-qr-light", dark: false)
        try I05TestHelper.capture(qrSheet, name: "s03-qr-dark", dark: true)
    }
}
