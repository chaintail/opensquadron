import ChainCore
import CryptoKit
@testable import OpenSquadron
import XCTest

/// Offline tests for default RPC settings, indexed-method routing, and chunked two-endpoint
/// verification, plus the explicit opt-in live check against the two default mainnet endpoints
/// (`IOS_LIVE_RPC_CHECK=1`, skipped in every offline test run, read-only, <= 10 requests/endpoint).
final class LiveEndpointCheckTests: XCTestCase {
    /// Public mainnet Squads v4 multisig with on-chain proposals (`apps/web/src/data/live/mainnet.check.ts`).
    private let publicMultisig = "CpPbqFpDG6TrhNseVpcA4xCTWiKMFgj2D8uyir411pim"

    private static let allowedReadOnlyMethods: Set<String> = [
        "getMultipleAccounts",
        "getAccountInfo",
        "getProgramAccounts",
        "getEpochInfo",
        "getLatestBlockhash",
        "isBlockhashValid",
        "getSlot",
        "getBlockHeight",
    ]

    // MARK: - Offline Tests (always run)

    func testDefaultEndpointsAreTwoIndependentHttpsProviders() throws {
        let defaults = AppSettings()
        XCTAssertEqual(defaults.primaryEndpoint, "https://api.mainnet-beta.solana.com")
        XCTAssertEqual(defaults.secondaryEndpoint, "https://solana-rpc.publicnode.com")
        XCTAssertEqual(defaults.serverUrl, "")
        XCTAssertFalse(
            SettingsProbe.sameProvider(defaults.primaryEndpoint, try XCTUnwrap(defaults.secondaryEndpoint)),
            "Default primary and secondary endpoints must be independent providers"
        )
        let rpc = try LiveChainComposition.makeRpcClient(settings: defaults)
        XCTAssertEqual(rpc.endpoint, defaults.primaryEndpoint)
        XCTAssertEqual(rpc.verificationEndpoint, defaults.secondaryEndpoint)
    }

    func testIndexedMethodRoutingFallsBackToSupportingEndpointAndVerifiesEveryAccountOnBoth() async throws {
        // Endpoint 1 refuses getProgramAccounts with HTTP 403 (PublicNode behavior);
        // Endpoint 2 answers getProgramAccounts; BOTH answer getMultipleAccounts in <= 10 batches.
        let accKeys = (0..<12).map { i in
            var bytes = Data(repeating: 0x33, count: 32)
            bytes[0] = UInt8(i + 1)
            return Base58.encode(bytes)
        }
        let owner = SquadsPda.programId
        let payload = Data([1, 2, 3, 4, 5, 6, 7, 8]).base64EncodedString()

        let transport = OfflineRoutingTransport(
            refuseGpaOnHosts: ["rpc-one.example"],
            maxMultiAccountsPerHost: ["rpc-one.example": 10, "rpc-two.test": 10],
            accounts: Dictionary(uniqueKeysWithValues: accKeys.map { ($0, (owner: owner, dataB64: payload)) })
        )
        let settings = AppSettings(
            rpcPrimary: "https://rpc-one.example",
            rpcSecondary: "https://rpc-two.test",
            serverUrl: ""
        )
        let reader = try LiveChainComposition.makeReader(settings: settings, transport: transport)
        let result = try await reader.discoverAndVerifyProgramAccounts(
            programId: owner,
            filters: [.memcmp(offset: 0, bytesB58: Base58.encode(Data([1, 2, 3, 4])))]
        )

        XCTAssertEqual(result.listedByEndpoint, "https://rpc-two.test")
        XCTAssertEqual(result.accounts.count, 12)
        XCTAssertEqual(result.read?.match, true)
        XCTAssertEqual(result.read?.accounts.count, 12)
        // Both endpoints received 2 chunked getMultipleAccounts calls (10 + 2).
        XCTAssertEqual(transport.multiCalls(forHost: "rpc-one.example"), [10, 2])
        XCTAssertEqual(transport.multiCalls(forHost: "rpc-two.test"), [10, 2])
        XCTAssertEqual(transport.gpaCalls(forHost: "rpc-one.example"), 1)
        XCTAssertEqual(transport.gpaCalls(forHost: "rpc-two.test"), 1)
    }

    func testListedAccountsMismatchThrowsStopWithNoBytes() async throws {
        let addr = Base58.encode(Data(repeating: 0x77, count: 32))
        let owner = SquadsPda.programId
        let transport = OfflineRoutingTransport(
            refuseGpaOnHosts: [],
            maxMultiAccountsPerHost: [:],
            accounts: [addr: (owner: owner, dataB64: Data([1, 2, 3, 4]).base64EncodedString())],
            corruptSecondaryAddress: addr
        )
        let settings = AppSettings(
            rpcPrimary: "https://rpc-one.example",
            rpcSecondary: "https://rpc-two.test",
            serverUrl: ""
        )
        let reader = try LiveChainComposition.makeReader(settings: settings, transport: transport)
        do {
            _ = try await reader.discoverAndVerifyProgramAccounts(programId: owner, filters: [])
            XCTFail("Expected VerificationMismatchError when the two endpoints disagree on listed account bytes")
        } catch let mismatch as VerificationMismatchError {
            XCTAssertFalse(mismatch.read.match)
            XCTAssertEqual(mismatch.read.endpoints, ["https://rpc-one.example", "https://rpc-two.test"])
        }
    }

    func testLiveCompositionRefusesSameProviderOrInvalidEndpoints() {
        let sameProvider = AppSettings(
            rpcPrimary: "https://mainnet.helius-rpc.com",
            rpcSecondary: "https://rpc.helius-rpc.com",
            serverUrl: ""
        )
        XCTAssertThrowsError(try LiveChainComposition.makeSignBackend(settings: sameProvider)) { error in
            XCTAssertEqual(error as? LiveCompositionError, .sameProviderEndpoints)
        }

        let insecure = AppSettings(
            rpcPrimary: "http://insecure.example.com",
            rpcSecondary: "https://solana-rpc.publicnode.com",
            serverUrl: ""
        )
        XCTAssertThrowsError(try LiveChainComposition.makeSignBackend(settings: insecure))
    }

    func testVerifiedClockAgreementPicksEarlierTimestampAndRejectsLargeGap() async throws {
        func clockB64(slot: UInt64, unixTs: Int64) -> String {
            var data = Data(count: 40)
            var s = slot.littleEndian
            var t = unixTs.littleEndian
            withUnsafeBytes(of: &s) { data.replaceSubrange(0..<8, with: $0) }
            withUnsafeBytes(of: &t) { data.replaceSubrange(32..<40, with: $0) }
            return data.base64EncodedString()
        }

        let settings = AppSettings(
            rpcPrimary: "https://rpc-one.example",
            rpcSecondary: "https://rpc-two.test",
            serverUrl: ""
        )
        let okTransport = OfflineRoutingTransport(
            refuseGpaOnHosts: [],
            maxMultiAccountsPerHost: [:],
            accounts: [ApproverFlow.clockSysvarAddress: (owner: ApproverFlow.sysvarProgramId, dataB64: clockB64(slot: 1000, unixTs: 1_700_000_000))],
            secondaryOverrides: [ApproverFlow.clockSysvarAddress: clockB64(slot: 1002, unixTs: 1_700_000_001)]
        )
        let okReader = try LiveChainComposition.makeReader(settings: settings, transport: okTransport)
        let agreedMs = try await okReader.readVerifiedClock()
        XCTAssertEqual(agreedMs, 1_700_000_000_000)

        let badTransport = OfflineRoutingTransport(
            refuseGpaOnHosts: [],
            maxMultiAccountsPerHost: [:],
            accounts: [ApproverFlow.clockSysvarAddress: (owner: ApproverFlow.sysvarProgramId, dataB64: clockB64(slot: 1000, unixTs: 1_700_000_000))],
            secondaryOverrides: [ApproverFlow.clockSysvarAddress: clockB64(slot: 1200, unixTs: 1_700_000_001)]
        )
        let badReader = try LiveChainComposition.makeReader(settings: settings, transport: badTransport)
        do {
            _ = try await badReader.readVerifiedClock()
            XCTFail("Expected VerificationMismatchError when Clock slot gap exceeds 150")
        } catch let mismatch as VerificationMismatchError {
            XCTAssertFalse(mismatch.read.match)
        }
    }

    // MARK: - Opt-in Live Mainnet Check (skipped offline)

    func testLiveDefaultEndpointsServeHomeScreenReads() async throws {
        try XCTSkipUnless(
            ProcessInfo.processInfo.environment["IOS_LIVE_RPC_CHECK"] == "1",
            "Skipped during offline test runs (set IOS_LIVE_RPC_CHECK=1 to run against live mainnet defaults)."
        )

        let defaults = AppSettings()
        let primary = defaults.primaryEndpoint
        let secondary = try XCTUnwrap(defaults.secondaryEndpoint, "Default settings must expose a secondary RPC endpoint")
        XCTAssertFalse(SettingsProbe.sameProvider(primary, secondary))

        let transport = CountingReadOnlyTransport(maxPerEndpoint: 10)
        print("LIVE-CHECK primary=\(primary) secondary=\(secondary)")

        // 1. Run the real home screen + proposals verified reader on the two default endpoints.
        let reader = try LiveChainComposition.makeReader(settings: defaults, transport: transport)
        let home = try await reader.loadSquadronHomeAndProposals(multisig: publicMultisig, maxProposals: 2)
        XCTAssertEqual(home.snapshot.multisig.value, publicMultisig)
        XCTAssertGreaterThan(home.snapshot.threshold, 0)
        XCTAssertGreaterThan(home.snapshot.members.count, 0)
        XCTAssertEqual(home.listingEndpoint, primary)
        XCTAssertGreaterThan(home.proposals.count, 0, "Expected verified on-chain proposals from public multisig")
        for proposal in home.proposals {
            XCTAssertTrue(proposal.read.match, "Every proposal must verify across both default endpoints")
            XCTAssertEqual(proposal.read.endpoints, [primary, secondary])
        }

        // 2. Verify two-endpoint latest blockhash + height agreement (signing-path readiness).
        let verifiedBlock = try await reader.dualRpc.readVerifiedLatestBlockhash(commitment: .confirmed)
        XCTAssertFalse(verifiedBlock.blockhash.isEmpty)
        XCTAssertGreaterThan(verifiedBlock.lastValidBlockHeight, 0)

        // 3. Prove method routing works even when endpoints are swapped (secondary first, primary second):
        //    PublicNode refuses getProgramAccounts -> routes listing to api.mainnet-beta.solana.com ->
        //    verifies every listed account on BOTH endpoints.
        let swappedSettings = AppSettings(rpcPrimary: secondary, rpcSecondary: primary, serverUrl: "")
        let swappedReader = try LiveChainComposition.makeReader(settings: swappedSettings, transport: transport)
        let proposalDisc = Data(SHA256.hash(data: Data("account:Proposal".utf8)).prefix(8))
        let filters: [ProgramAccountFilter] = [
            .memcmp(offset: 0, bytesB58: Base58.encode(proposalDisc)),
            .memcmp(offset: 8, bytesB58: publicMultisig),
        ]
        let routed = try await swappedReader.discoverAndVerifyProgramAccounts(
            programId: SquadsPda.programId,
            filters: filters,
            maxAccounts: 2
        )
        XCTAssertEqual(routed.listedByEndpoint, primary, "Indexed listing must route to supporting endpoint")
        XCTAssertGreaterThan(routed.accounts.count, 0)
        XCTAssertEqual(routed.read?.match, true)

        let counts = transport.counts()
        print("LIVE-CHECK PASS proposals=\(home.proposals.count) threshold=\(home.snapshot.threshold)/\(home.snapshot.members.count) slot=\(home.snapshot.slot) vault0Lamports=\(home.vault0Lamports) listedBy=\(home.listingEndpoint ?? "none") swappedListedBy=\(routed.listedByEndpoint) blockhashSlot=\(verifiedBlock.primarySlot)/\(verifiedBlock.secondarySlot)")
        print("LIVE-CHECK counts=\(counts)")
        for line in transport.summaryLines() {
            print(line)
        }

        for (host, count) in counts {
            XCTAssertLessThanOrEqual(count, 10, "Exceeded 10 requests on \(host)")
        }
    }

    // MARK: - Test Transports

    private final class OfflineRoutingTransport: RpcTransport, @unchecked Sendable {
        private let lock = NSLock()
        let refuseGpaOnHosts: Set<String>
        let maxMultiAccountsPerHost: [String: Int]
        let accounts: [String: (owner: String, dataB64: String)]
        let corruptSecondaryAddress: String?
        let secondaryOverrides: [String: String]

        private var multiSizesByHost: [String: [Int]] = [:]
        private var gpaCountByHost: [String: Int] = [:]

        init(
            refuseGpaOnHosts: Set<String>,
            maxMultiAccountsPerHost: [String: Int],
            accounts: [String: (owner: String, dataB64: String)],
            corruptSecondaryAddress: String? = nil,
            secondaryOverrides: [String: String] = [:]
        ) {
            self.refuseGpaOnHosts = refuseGpaOnHosts
            self.maxMultiAccountsPerHost = maxMultiAccountsPerHost
            self.accounts = accounts
            self.corruptSecondaryAddress = corruptSecondaryAddress
            self.secondaryOverrides = secondaryOverrides
        }

        func multiCalls(forHost host: String) -> [Int] {
            lock.withLock { multiSizesByHost[host] ?? [] }
        }

        func gpaCalls(forHost host: String) -> Int {
            lock.withLock { gpaCountByHost[host] ?? 0 }
        }

        func post(endpoint: URL, body: Data) async throws -> Data {
            let parsed = try StrictJSON.parse(body)
            let id = parsed["id"] ?? .null
            let method = parsed["method"]?.stringValue ?? ""
            let host = endpoint.host ?? ""

            switch method {
            case "getProgramAccounts":
                lock.withLock { gpaCountByHost[host, default: 0] += 1 }
                if refuseGpaOnHosts.contains(host) {
                    throw RpcError.httpStatus(403)
                }
                let rows: [JSONValue] = accounts.keys.sorted().map { key in
                    let entry = accounts[key]!
                    return .object([
                        "pubkey": .string(key),
                        "account": .object([
                            "data": .array([.string(entry.dataB64), .string("base64")]),
                            "owner": .string(entry.owner),
                            "lamports": .number("2000000"),
                            "executable": .bool(false),
                            "rentEpoch": .number("0"),
                        ]),
                    ])
                }
                return StrictJSON.encodeData(.object([
                    "jsonrpc": .string("2.0"),
                    "id": id,
                    "result": .object([
                        "context": .object(["slot": .number("1000")]),
                        "value": .array(rows),
                    ]),
                ]), sortedKeys: false)

            case "getMultipleAccounts":
                let keys = parsed["params"]?.arrayValue?.first?.arrayValue?.compactMap(\.stringValue) ?? []
                lock.withLock { multiSizesByHost[host, default: []].append(keys.count) }
                if let limit = maxMultiAccountsPerHost[host], keys.count > limit {
                    throw RpcError.httpStatus(403)
                }
                let isSecondary = host == "rpc-two.test"
                let rows: [JSONValue] = keys.map { key in
                    guard let entry = accounts[key] else { return .null }
                    let dataB64: String
                    if isSecondary, let overrideB64 = secondaryOverrides[key] {
                        dataB64 = overrideB64
                    } else if isSecondary && key == corruptSecondaryAddress {
                        dataB64 = Data([9, 9, 9, 9]).base64EncodedString()
                    } else {
                        dataB64 = entry.dataB64
                    }
                    return .object([
                        "data": .array([.string(dataB64), .string("base64")]),
                        "owner": .string(entry.owner),
                        "lamports": .number("2000000"),
                        "executable": .bool(false),
                        "rentEpoch": .number("0"),
                    ])
                }
                return StrictJSON.encodeData(.object([
                    "jsonrpc": .string("2.0"),
                    "id": id,
                    "result": .object([
                        "context": .object(["slot": .number("1000")]),
                        "value": .array(rows),
                    ]),
                ]), sortedKeys: false)

            default:
                throw RpcError.rpcResponse(code: -32601, message: "Method not supported: \(method)")
            }
        }
    }

    private final class CountingReadOnlyTransport: RpcTransport, @unchecked Sendable {
        struct Record {
            let host: String
            let method: String
            let status: Int
            let preview: String
        }

        private let lock = NSLock()
        private let maxPerEndpoint: Int
        private let session: URLSession
        private var countsByHost: [String: Int] = [:]
        private(set) var records: [Record] = []

        init(maxPerEndpoint: Int = 10) {
            self.maxPerEndpoint = maxPerEndpoint
            let config = URLSessionConfiguration.ephemeral
            config.requestCachePolicy = .reloadIgnoringLocalAndRemoteCacheData
            config.urlCache = nil
            config.httpCookieStorage = nil
            config.httpShouldSetCookies = false
            config.timeoutIntervalForRequest = 15
            config.timeoutIntervalForResource = 15
            self.session = URLSession(configuration: config)
        }

        func post(endpoint: URL, body: Data) async throws -> Data {
            let parsed = try StrictJSON.parse(body)
            let method = parsed.objectValue?["method"]?.stringValue ?? "unknown"
            guard LiveEndpointCheckTests.allowedReadOnlyMethods.contains(method) else {
                throw RpcError.invalidArgument("Live check refused non-read-only RPC method: \(method)")
            }
            let host = endpoint.host ?? endpoint.absoluteString
            let count: Int = lock.withLock {
                let next = (countsByHost[host] ?? 0) + 1
                countsByHost[host] = next
                return next
            }
            guard count <= maxPerEndpoint else {
                throw RpcError.invalidArgument("Exceeded \(maxPerEndpoint) requests for \(host)")
            }

            var req = URLRequest(url: endpoint, cachePolicy: .reloadIgnoringLocalAndRemoteCacheData, timeoutInterval: 15)
            req.httpMethod = "POST"
            req.httpBody = body
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.setValue("application/json", forHTTPHeaderField: "Accept")
            req.setValue("no-store, no-cache", forHTTPHeaderField: "Cache-Control")

            let (data, response): (Data, URLResponse)
            do {
                (data, response) = try await session.data(for: req)
            } catch {
                lock.withLock {
                    records.append(Record(host: host, method: method, status: -1, preview: error.localizedDescription))
                }
                throw RpcError.transport("Network error on \(host): \(error.localizedDescription)")
            }

            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            let preview = String(decoding: data.prefix(200), as: UTF8.self)
                .replacingOccurrences(of: "\n", with: " ")
            lock.withLock {
                records.append(Record(host: host, method: method, status: status, preview: preview))
            }
            guard status == 200 else {
                throw RpcError.httpStatus(status)
            }
            return data
        }

        func summaryLines() -> [String] {
            lock.withLock {
                records.map { "  [\($0.host)] \($0.method) -> HTTP \($0.status) \($0.preview)" }
            }
        }

        func counts() -> [String: Int] {
            lock.withLock { countsByHost }
        }
    }
}
