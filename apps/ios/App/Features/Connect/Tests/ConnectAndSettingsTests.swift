import ChainCore
@testable import OpenSquadron
import SwiftUI
import XCTest

private final class FakeWalletConnector: WalletConnecting, @unchecked Sendable {
    var descriptors: [WalletDescriptor]
    var results: [WalletApp: Result<WalletSession, Error>]
    var disconnectCount = 0

    init(
        descriptors: [WalletDescriptor] = [
            WalletDescriptor(app: .phantom, installed: true),
            WalletDescriptor(app: .solflare, installed: false),
        ],
        results: [WalletApp: Result<WalletSession, Error>] = [:]
    ) {
        self.descriptors = descriptors
        self.results = results
    }

    @MainActor
    func availableWallets() -> [WalletDescriptor] {
        descriptors
    }

    func connect(_ app: WalletApp) async throws -> WalletSession {
        guard let result = results[app] else {
            throw WalletConnectionError.refused(app)
        }
        return try result.get()
    }

    func disconnect() async {
        disconnectCount += 1
    }
}

private struct FakeProbeTransport: SettingsProbeTransport {
    let handler: @Sendable (URL) async throws -> (Int, Data)

    func post(url: URL, body: Data, timeoutSeconds: TimeInterval) async throws -> (statusCode: Int, data: Data) {
        try await handler(url)
    }

    static func rpcResponse(slot: Int64, dataB64: String = "AAAA", lamports: UInt64 = 1_000_000) -> Data {
        let json: [String: Any] = [
            "jsonrpc": "2.0",
            "id": 1,
            "result": [
                "context": ["slot": slot],
                "value": [
                    [
                        "data": [dataB64, "base64"],
                        "lamports": lamports,
                        "owner": "Sysvar1111111111111111111111111111111111111",
                        "executable": false,
                    ]
                ],
            ],
        ]
        return (try? JSONSerialization.data(withJSONObject: json)) ?? Data()
    }
}

private struct FakeBiometrics: BiometricAuthenticating {
    let label: String
    let symbolName: String
    let allow: Bool

    init(label: String = "Face ID", symbolName: String = "faceid", allow: Bool = true) {
        self.label = label
        self.symbolName = symbolName
        self.allow = allow
    }

    func authenticate(reason: String) async -> Bool { allow }
}

private final class ConnectSchemeStubOpener: WalletURLOpening, @unchecked Sendable {
    private let lock = NSLock()
    let installed: Set<String>
    private(set) var queriedSchemes: [String] = []

    init(installed: Set<String>) {
        self.installed = installed
    }

    @MainActor func canOpenURL(_ url: URL) -> Bool {
        let scheme = url.scheme?.lowercased() ?? ""
        return lock.withLock {
            queriedSchemes.append(scheme)
            return installed.contains(scheme)
        }
    }

    @MainActor func open(_ url: URL) async -> Bool { false }
}

final class ConnectAndSettingsTests: XCTestCase {
    private let keyA = "EZJDf8Rnm4bXgJvTLfwYWZvdfe6X3w46Xbx8Ghnbv7qL"
    private let keyB = "4KDr9fQ5E6CP17E3wX3cS5QhmAiMGQrreWvsEKTZ4HHf"

    // MARK: - S01 Connect unit tests

    @MainActor
    func testRefusedSwitchDoesNotKeepPreviousSigningIdentity() async {
        let fake = FakeWalletConnector(results: [.phantom: .success(WalletSession(wallet: .phantom, publicKey: keyA))])
        let store = IdentityStore(connector: fake, defaults: I05TestHelper.makeEphemeralDefaults())
        await store.connect(.phantom)
        XCTAssertFalse(store.watch(keyB))
        await store.connect(.solflare)
        XCTAssertEqual(store.mode, .none)
        XCTAssertFalse(store.mode.canSign)
        XCTAssertEqual(store.refusedWallet, .solflare)
    }

    @MainActor
    func testAppLockCannotBeDisabledWhenAuthenticationFails() async {
        let store = SettingsStore(
            defaults: I05TestHelper.makeEphemeralDefaults(),
            biometrics: FakeBiometrics(allow: false),
            initialSettings: AppSettings(appLockEnabled: true)
        )
        await store.setAppLock(false)
        XCTAssertTrue(store.settings.appLockEnabled)
        XCTAssertTrue(store.appLockChangeFailed)
        XCTAssertFalse(store.changingAppLock)
    }

    func testValuationServerNeverProvidesVerificationRPC() throws {
        let settings = AppSettings(serverUrl: "https://values.example.org")
        let client = try LiveChainComposition.makeRpcClient(settings: settings)
        XCTAssertEqual(client.endpoint, AppSettings.publicMainnetRpc)
        XCTAssertEqual(client.verificationEndpoint, AppSettings.publicSecondaryMainnetRpc)
        XCTAssertEqual(settings.readEndpoint, settings.primaryEndpoint)
    }

    @MainActor
    func testWalletConnectSwitchAndDisconnect() async {
        let fake = FakeWalletConnector(
            descriptors: [
                WalletDescriptor(app: .phantom, installed: true),
                WalletDescriptor(app: .solflare, installed: true),
            ],
            results: [
                .phantom: .success(WalletSession(wallet: .phantom, publicKey: keyA)),
                .solflare: .success(WalletSession(wallet: .solflare, publicKey: keyB)),
            ]
        )
        let store = IdentityStore(connector: fake, defaults: I05TestHelper.makeEphemeralDefaults())
        XCTAssertEqual(store.mode, .none)

        await store.connect(.phantom)
        XCTAssertEqual(store.mode, .wallet(.phantom, keyA))
        XCTAssertTrue(store.mode.canSign)
        XCTAssertNil(store.connectingWallet)
        XCTAssertNil(store.refusedWallet)

        await store.connect(.solflare)
        XCTAssertEqual(store.mode, .wallet(.solflare, keyB))
        XCTAssertEqual(fake.disconnectCount, 1)

        await store.disconnect()
        XCTAssertEqual(store.mode, .none)
        XCTAssertEqual(fake.disconnectCount, 2)
    }

    @MainActor
    func testWalletRefusalAndRetry() async {
        let fake = FakeWalletConnector(
            results: [.phantom: .failure(WalletConnectionError.refused(.phantom))]
        )
        let store = IdentityStore(connector: fake, defaults: I05TestHelper.makeEphemeralDefaults())

        await store.connect(.phantom)
        XCTAssertEqual(store.mode, .none)
        XCTAssertEqual(store.refusedWallet, .phantom)

        fake.results[.phantom] = .success(WalletSession(wallet: .phantom, publicKey: keyA))
        await store.connect(.phantom)
        XCTAssertEqual(store.mode, .wallet(.phantom, keyA))
        XCTAssertNil(store.refusedWallet)
    }

    @MainActor
    func testWatchAddressValidation() {
        let defaults = I05TestHelper.makeEphemeralDefaults()
        let store = IdentityStore(connector: FakeWalletConnector(), defaults: defaults)

        XCTAssertFalse(store.watch("not-a-solana-address"))
        XCTAssertEqual(store.mode, .none)

        XCTAssertTrue(store.watch("  \(keyA)  "))
        XCTAssertEqual(store.mode, .watch(keyA))
        XCTAssertFalse(store.mode.canSign)

        store.stopWatching()
        XCTAssertEqual(store.mode, .none)
    }

    @MainActor
    func testConnectListsPhantomAndSolflareInstallStatesFromSchemeQueries() {
        let opener = ConnectSchemeStubOpener(installed: ["phantom"])
        let manager = DeeplinkWalletManager(
            appURL: URL(string: "https://app.opensquadron.com")!,
            urlOpener: opener,
            secretStore: InMemoryWalletSecretStore(),
            metadataStore: InMemoryWalletMetadataStore()
        )
        let store = IdentityStore(connector: manager, defaults: I05TestHelper.makeEphemeralDefaults())
        XCTAssertEqual(store.wallets, [
            WalletDescriptor(app: .phantom, installed: true),
            WalletDescriptor(app: .solflare, installed: false),
        ])
        XCTAssertEqual(opener.queriedSchemes, ["phantom", "solflare"])
    }

    // MARK: - S02 Settings unit tests

    func testSettingsEndpointValidationAndSameProviderCheck() {
        XCTAssertEqual(
            SettingsProbe.normalizeEndpoint("https://api.mainnet-beta.solana.com/"),
            "https://api.mainnet-beta.solana.com"
        )
        XCTAssertNil(SettingsProbe.normalizeEndpoint("http://api.mainnet-beta.solana.com"))
        XCTAssertNil(SettingsProbe.normalizeEndpoint("https://alice@api.mainnet-beta.solana.com"))
        XCTAssertNil(SettingsProbe.normalizeEndpoint("not a url"))

        // Two hosts of the same provider must be detected as one provider.
        XCTAssertTrue(SettingsProbe.sameProvider("https://mainnet.helius-rpc.com", "https://rpc.helius-rpc.com"))
        XCTAssertFalse(SettingsProbe.sameProvider("https://api.mainnet-beta.solana.com", "https://mainnet.helius-rpc.com"))
        XCTAssertEqual(SettingsProbe.slotText(381_245_117), "381,245,117")
    }

    func testSettingsProbeAgreeDownAndDisagree() async {
        let agreeTransport = FakeProbeTransport { url in
            let slot: Int64 = url.host?.contains("helius") == true ? 381_245_117 : 381_245_115
            return (200, FakeProbeTransport.rpcResponse(slot: slot))
        }
        let a = await SettingsProbe.probe(endpoint: "https://api.mainnet-beta.solana.com", transport: agreeTransport)
        let b = await SettingsProbe.probe(endpoint: "https://mainnet.helius-rpc.com", transport: agreeTransport)
        XCTAssertEqual(SettingsProbe.compare(a, b), .agree(slot: 381_245_117))

        XCTAssertEqual(SettingsProbe.compare(.failed, b), .down(.primary))
        XCTAssertEqual(SettingsProbe.compare(a, .failed), .down(.secondary))

        let mismatchData = EndpointProbeOutcome.ok(ms: 40, slot: 381_245_117, dataKey: "BBBB|base64|1000000")
        XCTAssertEqual(SettingsProbe.compare(a, mismatchData), .disagree)

        let farSlot = EndpointProbeOutcome.ok(ms: 40, slot: 381_245_500, dataKey: "AAAA|base64|1000000")
        XCTAssertEqual(SettingsProbe.compare(a, farSlot), .disagree)
    }

    @MainActor
    func testSettingsStoreRefusesSameProviderAndPersistsChanges() async {
        let transport = FakeProbeTransport { _ in
            (200, FakeProbeTransport.rpcResponse(slot: 381_245_117))
        }
        let defaults = I05TestHelper.makeEphemeralDefaults()
        let store = SettingsStore(
            defaults: defaults,
            transport: transport,
            biometrics: FakeBiometrics(label: "Face ID", allow: true),
            initialSettings: AppSettings(
                rpcPrimary: "https://mainnet.helius-rpc.com",
                rpcSecondary: "https://api.mainnet-beta.solana.com",
                serverUrl: "https://api.opensquadron.com",
                explorer: .solscan,
                appLockEnabled: false
            )
        )

        if case .failure(let err) = store.saveEndpoint("https://rpc.helius-rpc.com", for: .secondary) {
            XCTAssertEqual(err, .sameProvider)
        } else {
            XCTFail("Expected sameProvider refusal")
        }
        if case .failure(let err) = store.saveEndpoint("http://insecure.example.com", for: .secondary) {
            XCTAssertEqual(err, .invalidHttpsUrl)
        } else {
            XCTFail("Expected invalidHttpsUrl refusal")
        }
        if case .failure(let err) = store.saveEndpoint("https://rpc.triton.one", for: .secondary) {
            XCTFail("Unexpected save failure: \(err)")
        }

        await store.testEndpoints()
        if case .done(let first, let second, let verdict) = store.testRun {
            XCTAssertTrue(first.isOk)
            XCTAssertTrue(second.isOk)
            XCTAssertEqual(verdict, .agree(slot: 381_245_117))
        } else {
            XCTFail("Expected completed endpoint test run")
        }

        if case .failure(let err) = store.saveServerUrl("") {
            XCTFail("Unexpected server clear failure: \(err)")
        }
        XCTAssertEqual(store.settings.serverUrl, "")

        store.setExplorer(.solanaFM)
        XCTAssertEqual(store.settings.explorer, .solanaFM)

        await store.setAppLock(true)
        XCTAssertTrue(store.settings.appLockEnabled)
    }

    // MARK: - S01 & S02 Simulator Snapshot Renders

    @MainActor
    func testConnectSnapshotRenders() throws {
        let projection = try XCTUnwrap(TreasuryDataStore.buildDebugProjection())
        let discovered = [
            SquadronListItem(
                multisig: projection.overview.snapshot.multisig,
                name: "Operations",
                threshold: projection.overview.snapshot.threshold,
                memberCount: Int64(projection.overview.snapshot.members.filter(\.vote).count),
                navUsd: projection.overview.navUsd,
                pendingCount: projection.overview.pendingCount,
                health: SquadronListItemHealth(rawValue: "ok")!
            )
        ]

        let defaultIdentity = IdentityStore(
            connector: FakeWalletConnector(),
            defaults: I05TestHelper.makeEphemeralDefaults(),
            initialMode: IdentityMode.none
        )
        let settings = SettingsStore(defaults: I05TestHelper.makeEphemeralDefaults(), biometrics: FakeBiometrics())
        let defaultView = NavigationStack {
            ConnectScreen(identity: defaultIdentity, settings: settings, savedSquadrons: discovered.map { SquadronRowModel(item: $0, localName: nil) })
        }
        try I05TestHelper.capture(defaultView, name: "s01-default-light", dark: false)
        try I05TestHelper.capture(defaultView, name: "s01-default-dark", dark: true)
        try I05TestHelper.capture(defaultView, name: "s01-narrow-375-light", width: 375, height: 667, dark: false)
        try I05TestHelper.capture(defaultView, name: "s01-xxxl-light", dark: false, typeSize: .xxxLarge)

        let waitingIdentity = IdentityStore(
            connector: FakeWalletConnector(),
            defaults: I05TestHelper.makeEphemeralDefaults(),
            initialMode: IdentityMode.none,
            initialConnecting: .phantom
        )
        try I05TestHelper.capture(
            NavigationStack { ConnectScreen(identity: waitingIdentity, settings: settings) },
            name: "s01-waiting-light"
        )

        let connectedIdentity = IdentityStore(
            connector: FakeWalletConnector(),
            defaults: I05TestHelper.makeEphemeralDefaults(),
            initialMode: .wallet(.phantom, keyA)
        )
        let connectedView = NavigationStack {
            ConnectScreen(identity: connectedIdentity, settings: settings, savedSquadrons: discovered.map { SquadronRowModel(item: $0, localName: nil) })
        }
        try I05TestHelper.capture(connectedView, name: "s01-connected-light", dark: false)
        try I05TestHelper.capture(connectedView, name: "s01-connected-dark", dark: true)

        let refusedIdentity = IdentityStore(
            connector: FakeWalletConnector(),
            defaults: I05TestHelper.makeEphemeralDefaults(),
            initialMode: IdentityMode.none,
            initialRefused: .phantom
        )
        try I05TestHelper.capture(
            NavigationStack { ConnectScreen(identity: refusedIdentity, settings: settings) },
            name: "s01-refused-light"
        )

        let watchSheet = WatchAddressSheet(initialInput: "bad-key", initialInvalid: true, onWatch: { _ in false }, onClose: {})
        try I05TestHelper.capture(watchSheet, name: "s01-watch-invalid-light")
    }

    @MainActor
    func testSettingsSnapshotRenders() throws {
        let baseSettings = AppSettings(
            rpcPrimary: "https://api.mainnet-beta.solana.com",
            rpcSecondary: "https://api.opensquadron.com/v1/rpc",
            serverUrl: "https://api.opensquadron.com",
            explorer: .solscan,
            appLockEnabled: true
        )

        let defaultStore = SettingsStore(
            defaults: I05TestHelper.makeEphemeralDefaults(),
            biometrics: FakeBiometrics(label: "Face ID"),
            initialSettings: baseSettings,
            initialTestRun: .idle
        )
        let defaultView = NavigationStack { SettingsScreen(store: defaultStore) }
        try I05TestHelper.capture(defaultView, name: "s02-default-light", dark: false)
        try I05TestHelper.capture(defaultView, name: "s02-default-dark", dark: true)
        try I05TestHelper.capture(defaultView, name: "s02-narrow-375-light", width: 375, height: 667, dark: false)
        try I05TestHelper.capture(defaultView, name: "s02-xxxl-light", dark: false, typeSize: .xxxLarge)

        let passStore = SettingsStore(
            defaults: I05TestHelper.makeEphemeralDefaults(),
            biometrics: FakeBiometrics(label: "Face ID"),
            initialSettings: baseSettings,
            initialTestRun: .done(
                first: .ok(ms: 84, slot: 381_245_117, dataKey: "x"),
                second: .ok(ms: 112, slot: 381_245_117, dataKey: "x"),
                verdict: .agree(slot: 381_245_117)
            )
        )
        try I05TestHelper.capture(NavigationStack { SettingsScreen(store: passStore) }, name: "s02-pass-light", dark: false)
        try I05TestHelper.capture(NavigationStack { SettingsScreen(store: passStore) }, name: "s02-pass-dark", dark: true)

        let testingStore = SettingsStore(
            defaults: I05TestHelper.makeEphemeralDefaults(),
            biometrics: FakeBiometrics(label: "Face ID"),
            initialSettings: baseSettings,
            initialTestRun: .testing
        )
        try I05TestHelper.capture(NavigationStack { SettingsScreen(store: testingStore) }, name: "s02-testing-light")

        let failingStore = SettingsStore(
            defaults: I05TestHelper.makeEphemeralDefaults(),
            biometrics: FakeBiometrics(label: "Face ID"),
            initialSettings: baseSettings,
            initialTestRun: .done(
                first: .ok(ms: 84, slot: 381_245_117, dataKey: "x"),
                second: .failed,
                verdict: .down(.secondary)
            )
        )
        try I05TestHelper.capture(NavigationStack { SettingsScreen(store: failingStore) }, name: "s02-failing-light")

        let sameProviderStore = SettingsStore(
            defaults: I05TestHelper.makeEphemeralDefaults(),
            biometrics: FakeBiometrics(label: "Face ID"),
            initialSettings: AppSettings(
                rpcPrimary: "https://mainnet.helius-rpc.com",
                rpcSecondary: "https://rpc.helius-rpc.com",
                serverUrl: "",
                explorer: .solscan,
                appLockEnabled: false
            ),
            initialTestRun: .idle
        )
        try I05TestHelper.capture(NavigationStack { SettingsScreen(store: sameProviderStore) }, name: "s02-same-provider-light")

        let editInvalid = EndpointEditSheet(
            slot: .secondary,
            initialURL: "http://not-secure.example.com",
            otherURL: "https://api.mainnet-beta.solana.com",
            initialError: .invalidHttpsUrl,
            onSave: { _ in .failure(.invalidHttpsUrl) },
            onClose: {}
        )
        try I05TestHelper.capture(editInvalid, name: "s02-edit-invalid-light")
    }
}
