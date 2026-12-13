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

    func testValuationServerNeverProvidesVerificationRPC() throws {
        let settings = AppSettings(serverUrl: "https://values.example.org")
        let client = try LiveChainComposition.makeRpcClient(settings: settings)
        XCTAssertEqual(client.endpoint, AppSettings.publicMainnetRpc)
        XCTAssertEqual(client.verificationEndpoint, AppSettings.publicSecondaryMainnetRpc)
        XCTAssertEqual(settings.readEndpoint, settings.primaryEndpoint)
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

    // MARK: - S01 & S02 Simulator Snapshot Renders

}
