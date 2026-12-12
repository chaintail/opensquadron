import ChainCore
import Foundation
import XCTest

private final class StubRpcTransport: RpcTransport, @unchecked Sendable {
    typealias Handler = @Sendable (URL, JSONValue) throws -> Data

    private let lock = NSLock()
    private var handler: Handler
    private var recorded: [(endpoint: URL, body: JSONValue)] = []

    init(_ handler: @escaping Handler) {
        self.handler = handler
    }

    func setHandler(_ handler: @escaping Handler) {
        lock.lock()
        defer { lock.unlock() }
        self.handler = handler
    }

    var requests: [(endpoint: URL, body: JSONValue)] {
        lock.lock()
        defer { lock.unlock() }
        return recorded
    }

    func count(forHost host: String) -> Int {
        requests.filter { $0.endpoint.host == host }.count
    }

    func post(endpoint: URL, body: Data) async throws -> Data {
        let parsed = try StrictJSON.parse(body)
        let currentHandler: Handler = lock.withLock {
            recorded.append((endpoint, parsed))
            return handler
        }
        return try currentHandler(endpoint, parsed)
    }
}

final class SolanaRpcTests: XCTestCase {
    private static let primary = "https://rpc.alpha.example/rpc"
    private static let secondary = "https://rpc.beta.test/rpc"
    private static let addressA = "11111111111111111111111111111111"
    private static let addressB = Base58.encode(Data(repeating: 7, count: 32))
    private static let signatureA = Base58.encode(Data(repeating: 9, count: 64))

    private static func rpcEnvelope(id: JSONValue, result: JSONValue) -> Data {
        StrictJSON.encodeData(.object([
            "jsonrpc": .string("2.0"),
            "id": id,
            "result": result,
        ]), sortedKeys: false)
    }

    private static func rpcContext(_ value: JSONValue, slot: UInt64 = 500) -> JSONValue {
        .object([
            "context": .object(["slot": .uint64(slot)]),
            "value": value,
        ])
    }

    private static func accountJSON(
        data: Data = Data([1, 2, 3]),
        lamports: String = "18446744073709551615",
        owner: String? = nil,
        executable: Bool = false
    ) -> JSONValue {
        .object([
            "data": .array([.string(data.base64EncodedString()), .string("base64")]),
            "owner": .string(owner ?? addressA),
            "lamports": .number(lamports),
            "executable": .bool(executable),
            "rentEpoch": .number("0"),
        ])
    }

    func testMainnetRequiresBothProvidersAndFreshChecks() async throws {
        let main = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d"
        let transport = StubRpcTransport { _, body in
            Self.rpcEnvelope(id: body["id"] ?? .null, result: .string(main))
        }
        let client = try SolanaRpcClient(endpoint: Self.primary, verificationEndpoint: Self.secondary, transport: transport)
        try await client.verifyMainnet()
        for unavailable in [false, true] {
            for host in ["rpc.beta.test", "rpc.alpha.example", "both"] {
                transport.setHandler { url, body in
                    let wrong = host == "both" || host == url.host
                    let value: JSONValue = wrong ? (unavailable ? .null : .string("wrong-network")) : .string(main)
                    return Self.rpcEnvelope(id: body["id"] ?? .null, result: value)
                }
                do {
                    try await client.verifyMainnet()
                    XCTFail("Should have stopped when a provider switched clusters or returned no identity")
                } catch {
                    XCTAssertEqual(error as? MainnetVerificationError, unavailable ? .unavailable : .wrongNetwork)
                }
            }
        }
        XCTAssertEqual(transport.count(forHost: "rpc.alpha.example"), 7)
        XCTAssertEqual(transport.count(forHost: "rpc.beta.test"), 7)
        for request in transport.requests {
            XCTAssertEqual(request.body["method"], .string("getGenesisHash"))
            XCTAssertEqual(request.body["params"], .array([]))
        }
    }

    func testMainnetRejectsOneProviderAndRedactsTransportErrors() async throws {
        let transport = StubRpcTransport { _, _ in throw RpcError.protocolViolation("private endpoint") }
        for second in [nil, "https://two.alpha.example", Self.secondary] as [String?] {
            let client = try SolanaRpcClient(endpoint: Self.primary, verificationEndpoint: second, transport: transport)
            do {
                try await client.verifyMainnet()
                XCTFail("Could not have verified both providers")
            } catch {
                XCTAssertEqual(error as? MainnetVerificationError, .unavailable)
                XCTAssertFalse(error.localizedDescription.contains("private endpoint"))
            }
            if second != Self.secondary { XCTAssertTrue(transport.requests.isEmpty) }
        }
    }

    func testReadVerifiedPreservesExactU64LamportsNullsAndEvidence() async throws {
        let transport = StubRpcTransport { endpoint, body in
            let id = body["id"] ?? .null
            let slot: UInt64 = endpoint.host == "rpc.alpha.example" ? 500 : 501
            return Self.rpcEnvelope(id: id, result: Self.rpcContext(.array([Self.accountJSON(), .null]), slot: slot))
        }
        let client = try SolanaRpcClient(endpoint: Self.primary, verificationEndpoint: Self.secondary, transport: transport)
        let verified = try await client.readVerified([Self.addressA, Self.addressB], minContextSlot: 490)

        XCTAssertEqual(verified.accounts.count, 2)
        XCTAssertEqual(verified.accounts[0]?.lamports, "18446744073709551615")
        XCTAssertEqual(verified.accounts[0]?.slot, 500)
        XCTAssertNil(verified.accounts[1])
        XCTAssertTrue(verified.read.match)
        XCTAssertEqual(verified.read.endpoints, [Self.primary, Self.secondary])
        XCTAssertEqual(
            verified.read.accounts[0].dataHash,
            ByteCodec.sha256Hex(Data([1, 1, 2, 3]))
        )
        XCTAssertEqual(
            verified.read.accounts[1].dataHash,
            ByteCodec.sha256Hex(Data([0]))
        )
        XCTAssertEqual(transport.count(forHost: "rpc.alpha.example"), 1)
        XCTAssertEqual(transport.count(forHost: "rpc.beta.test"), 1)

        for req in transport.requests {
            XCTAssertEqual(req.body["method"], .string("getMultipleAccounts"))
            let params = try XCTUnwrap(req.body["params"]?.arrayValue)
            XCTAssertEqual(params[1]["encoding"], .string("base64"))
            XCTAssertEqual(params[1]["commitment"], .string("confirmed"))
            XCTAssertEqual(params[1]["minContextSlot"], .number("490"))
        }
    }

    func testEveryAccountDisagreementStopsWithoutPayloadOrRetry() async throws {
        let variants: [JSONValue] = [
            Self.accountJSON(data: Data([1, 2, 4])),
            Self.accountJSON(lamports: "1"),
            Self.accountJSON(owner: Self.addressB),
            Self.accountJSON(executable: true),
            .null,
        ]

        for variant in variants {
            let transport = StubRpcTransport { endpoint, body in
                let id = body["id"] ?? .null
                let row = endpoint.host == "rpc.alpha.example" ? Self.accountJSON() : variant
                return Self.rpcEnvelope(id: id, result: Self.rpcContext(.array([row])))
            }
            let client = try SolanaRpcClient(endpoint: Self.primary, verificationEndpoint: Self.secondary, transport: transport)
            do {
                _ = try await client.readVerified([Self.addressA])
                XCTFail("Expected VerificationMismatchError")
            } catch let error as VerificationMismatchError {
                XCTAssertFalse(error.read.match)
                XCTAssertEqual(error.read.endpoints, [Self.primary, Self.secondary])
                XCTAssertEqual(error.read.accounts.count, 1)
            }
            XCTAssertEqual(transport.count(forHost: "rpc.alpha.example"), 1)
            XCTAssertEqual(transport.count(forHost: "rpc.beta.test"), 1)
        }
    }

    func testMissingVersusEmptyAccountIsAMismatch() async throws {
        let transport = StubRpcTransport { endpoint, body in
            let id = body["id"] ?? .null
            let row: JSONValue = endpoint.host == "rpc.alpha.example" ? .null : Self.accountJSON(data: Data())
            return Self.rpcEnvelope(id: id, result: Self.rpcContext(.array([row])))
        }
        let client = try SolanaRpcClient(endpoint: Self.primary, verificationEndpoint: Self.secondary, transport: transport)
        do {
            _ = try await client.readVerified([Self.addressA])
            XCTFail("Expected VerificationMismatchError")
        } catch let error as VerificationMismatchError {
            XCTAssertFalse(error.read.match)
        }
    }

    func testNoCachingAcrossVerifiedReads() async throws {
        let transport = StubRpcTransport { _, body in
            let id = body["id"] ?? .null
            return Self.rpcEnvelope(id: id, result: Self.rpcContext(.array([Self.accountJSON()])))
        }
        let client = try SolanaRpcClient(endpoint: Self.primary, verificationEndpoint: Self.secondary, transport: transport)
        _ = try await client.readVerified([Self.addressA])

        transport.setHandler { endpoint, body in
            let id = body["id"] ?? .null
            let row = endpoint.host == "rpc.alpha.example" ? Self.accountJSON() : Self.accountJSON(data: Data([99]))
            return Self.rpcEnvelope(id: id, result: Self.rpcContext(.array([row])))
        }
        do {
            _ = try await client.readVerified([Self.addressA])
            XCTFail("Expected VerificationMismatchError on second read")
        } catch is VerificationMismatchError {
            // Expected.
        }
        XCTAssertEqual(transport.count(forHost: "rpc.alpha.example"), 2)
        XCTAssertEqual(transport.count(forHost: "rpc.beta.test"), 2)
    }

    func testProviderIndependenceAndSigningValidationFailBeforeNetwork() async throws {
        let transport = StubRpcTransport { _, _ in
            XCTFail("Transport should not be invoked for invalid configuration")
            return Data()
        }

        let badPairs: [(String, String)] = [
            (Self.primary, Self.primary),
            (Self.primary, "https://other.alpha.example/rpc"),
            (Self.primary, "https://RPC.ALPHA.EXAMPLE.:8443/other"),
            ("https://one.provider.co.uk/rpc", "https://two.other.co.uk/rpc"),
        ]
        for (a, b) in badPairs {
            let client = try SolanaRpcClient(endpoint: a, verificationEndpoint: b, transport: transport)
            do {
                _ = try await client.readVerified([Self.addressA])
                XCTFail("Expected sameProviderDomain for \(a) vs \(b)")
            } catch RpcError.sameProviderDomain {
                // Expected.
            }
        }

        var userInfoComponents = URLComponents()
        userInfoComponents.scheme = "https"
        userInfoComponents.user = "acct"
        userInfoComponents.password = "pw"
        userInfoComponents.host = "alpha.example"
        userInfoComponents.path = "/rpc"
        let userInfoEndpoint = try XCTUnwrap(userInfoComponents.string)

        let badEndpoints = [
            "http://alpha.example/rpc",
            userInfoEndpoint,
            "https://alpha.example/rpc#frag",
            "https://127.0.0.1/rpc",
            "https://localhost/rpc",
        ]
        for bad in badEndpoints {
            XCTAssertThrowsError(try SolanaRpcClient(endpoint: bad, verificationEndpoint: Self.secondary, transport: transport), bad)
        }

        let single = try SolanaRpcClient(endpoint: Self.primary, verificationEndpoint: nil, transport: transport)
        do {
            _ = try await single.readVerified([Self.addressA])
            XCTFail("Expected missingVerificationEndpoint")
        } catch RpcError.missingVerificationEndpoint {
            // Expected.
        }

        let client = try SolanaRpcClient(endpoint: Self.primary, verificationEndpoint: Self.secondary, transport: transport)
        do {
            _ = try await client.readVerified([Self.addressA], commitment: .processed)
            XCTFail("Expected invalidArgument for processed commitment")
        } catch RpcError.invalidArgument {}

        do {
            _ = try await client.readVerified([])
            XCTFail("Expected invalidArgument for empty batch")
        } catch RpcError.invalidArgument {}

        do {
            _ = try await client.readVerified(Array(repeating: Self.addressA, count: 101))
            XCTFail("Expected invalidArgument for >100 accounts")
        } catch RpcError.invalidArgument {}

        XCTAssertTrue(transport.requests.isEmpty)
    }

    func testSlotGapsStaleContextAndShortResponsesFailClosed() async throws {
        let transport = StubRpcTransport { endpoint, body in
            let id = body["id"] ?? .null
            let slot: UInt64 = endpoint.host == "rpc.alpha.example" ? 500 : 651
            return Self.rpcEnvelope(id: id, result: Self.rpcContext(.array([Self.accountJSON()]), slot: slot))
        }
        let client = try SolanaRpcClient(endpoint: Self.primary, verificationEndpoint: Self.secondary, transport: transport)
        do {
            _ = try await client.readVerified([Self.addressA])
            XCTFail("Expected slot gap protocolViolation")
        } catch RpcError.protocolViolation {}

        transport.setHandler { _, body in
            let id = body["id"] ?? .null
            return Self.rpcEnvelope(id: id, result: Self.rpcContext(.array([Self.accountJSON()]), slot: 499))
        }
        do {
            _ = try await client.readVerified([Self.addressA], minContextSlot: 500)
            XCTFail("Expected stale slot protocolViolation")
        } catch RpcError.protocolViolation {}

        transport.setHandler { _, body in
            let id = body["id"] ?? .null
            return Self.rpcEnvelope(id: id, result: Self.rpcContext(.array([]), slot: 500))
        }
        do {
            _ = try await client.readVerified([Self.addressA])
            XCTFail("Expected short account count protocolViolation")
        } catch RpcError.protocolViolation {}
    }

    func testLookupTableAlwaysUsesBothProvidersAndValidatesLayout() async throws {
        var raw = Data(repeating: 0, count: 88)
        raw[0] = 1
        for i in 4..<12 { raw[i] = 0xff }
        raw[12] = 12
        raw[20] = 1
        raw[21] = 1
        raw.replaceSubrange(22..<54, with: try Base58.decodePublicKey(Self.addressB))
        raw.replaceSubrange(56..<88, with: try Base58.decodePublicKey(Self.addressA))
        let validRaw = raw

        let transport = StubRpcTransport { _, body in
            let id = body["id"] ?? .null
            return Self.rpcEnvelope(
                id: id,
                result: Self.rpcContext(.array([Self.accountJSON(data: validRaw, owner: LookupTables.programId)]))
            )
        }
        let client = try SolanaRpcClient(endpoint: Self.primary, verificationEndpoint: Self.secondary, transport: transport)
        let fetchedTable = try await client.getLookupTable(Self.addressB)
        let table = try XCTUnwrap(fetchedTable)
        XCTAssertEqual(table.address, Self.addressB)
        XCTAssertEqual(table.authority, Self.addressB)
        XCTAssertEqual(table.deactivationSlot, "18446744073709551615")
        XCTAssertEqual(table.lastExtendedSlot, 12)
        XCTAssertEqual(table.lastExtendedSlotStartIndex, 1)
        XCTAssertEqual(table.addresses, [Self.addressA])
        XCTAssertEqual(transport.count(forHost: "rpc.alpha.example"), 1)
        XCTAssertEqual(transport.count(forHost: "rpc.beta.test"), 1)

        var tamperedBytes = validRaw
        tamperedBytes[56] = 1
        let tampered = tamperedBytes
        transport.setHandler { endpoint, body in
            let id = body["id"] ?? .null
            let bytes = endpoint.host == "rpc.alpha.example" ? validRaw : tampered
            return Self.rpcEnvelope(
                id: id,
                result: Self.rpcContext(.array([Self.accountJSON(data: bytes, owner: LookupTables.programId)]))
            )
        }
        do {
            _ = try await client.getLookupTable(Self.addressB)
            XCTFail("Expected VerificationMismatchError")
        } catch is VerificationMismatchError {}

        // Malformed owner fails closed after verified comparison.
        transport.setHandler { _, body in
            let id = body["id"] ?? .null
            return Self.rpcEnvelope(
                id: id,
                result: Self.rpcContext(.array([Self.accountJSON(data: validRaw, owner: Self.addressA)]))
            )
        }
        do {
            _ = try await client.getLookupTable(Self.addressB)
            XCTFail("Expected protocolViolation for wrong LUT owner")
        } catch RpcError.protocolViolation {}
    }

    func testGetAccountsChunkingBlockhashSimulateSendAndStatuses() async throws {
        let transport = StubRpcTransport { _, body in
            let id = body["id"] ?? .null
            let method = body["method"]?.stringValue ?? ""
            switch method {
            case "getMultipleAccounts":
                let keys = body["params"]?.arrayValue?.first?.arrayValue ?? []
                let rows = keys.enumerated().map { idx, _ -> JSONValue in
                    idx == 0 ? Self.accountJSON() : .null
                }
                return Self.rpcEnvelope(id: id, result: Self.rpcContext(.array(rows)))
            case "getLatestBlockhash":
                return Self.rpcEnvelope(id: id, result: Self.rpcContext(.object([
                    "blockhash": .string(Self.addressB),
                    "lastValidBlockHeight": .number("999"),
                ])))
            case "simulateTransaction":
                return Self.rpcEnvelope(id: id, result: Self.rpcContext(.object([
                    "err": .null,
                    "logs": .array([.string("Program success")]),
                    "unitsConsumed": .number("12345"),
                    "accounts": .array([Self.accountJSON(), .null]),
                ])))
            case "sendTransaction":
                return Self.rpcEnvelope(id: id, result: .string(Self.signatureA))
            case "getSignatureStatuses":
                let sigs = body["params"]?.arrayValue?.first?.arrayValue ?? []
                let rows = sigs.enumerated().map { idx, _ -> JSONValue in
                    idx == 0 ? .null : .object([
                        "slot": .number("498"),
                        "confirmationStatus": .string("confirmed"),
                        "err": .object(["InstructionError": .array([.number("0"), .string("Custom")])]),
                    ])
                }
                return Self.rpcEnvelope(id: id, result: Self.rpcContext(.array(rows)))
            default:
                throw RpcError.protocolViolation("Unexpected method \(method)")
            }
        }

        let client = try SolanaRpcClient(endpoint: Self.primary, verificationEndpoint: Self.secondary, transport: transport)

        let batch = try await client.getAccounts(Array(repeating: Self.addressA, count: 100) + [Self.addressB])
        XCTAssertEqual(batch.count, 101)
        XCTAssertEqual(batch[100]?.address, Self.addressB)

        let blockhash = try await client.getLatestBlockhash(commitment: .finalized)
        XCTAssertEqual(blockhash.blockhash, Self.addressB)
        XCTAssertEqual(blockhash.lastValidBlockHeight, 999)
        XCTAssertEqual(blockhash.slot, 500)

        let sim = try await client.simulate(
            txB64: "AQID",
            options: SimulateOptions(sigVerify: false, replaceRecentBlockhash: true, accounts: [Self.addressA, Self.addressB])
        )
        XCTAssertNil(sim.err)
        XCTAssertEqual(sim.unitsConsumed, 12345)
        XCTAssertEqual(sim.logs, ["Program success"])
        XCTAssertEqual(sim.accounts?.count, 2)
        XCTAssertNil(sim.accounts?[1])

        do {
            _ = try await client.simulate(txB64: "AQID", options: SimulateOptions(sigVerify: true, replaceRecentBlockhash: true))
            XCTFail("Expected invalidArgument when sigVerify && replaceRecentBlockhash")
        } catch RpcError.invalidArgument {}

        let sig = try await client.send(txB64: "AQID")
        XCTAssertEqual(sig, Self.signatureA)

        let statuses = try await client.getSignatureStatuses([Self.signatureA, Self.signatureA])
        XCTAssertNil(statuses[0])
        XCTAssertEqual(statuses[1]?.signature, Self.signatureA)
        XCTAssertEqual(statuses[1]?.confirmationStatus, .confirmed)
        XCTAssertEqual(statuses[1]?.err, #"{"InstructionError":[0,"Custom"]}"#)
    }

    func testEnvelopeErrorsAndMalformedAccountsFailClosed() async throws {
        let transport = StubRpcTransport { _, _ in
            Data(#"{"jsonrpc":"2.0","id":999,"result":null}"#.utf8)
        }
        let client = try SolanaRpcClient(endpoint: Self.primary, verificationEndpoint: Self.secondary, transport: transport)
        do {
            _ = try await client.getAccount(Self.addressA)
            XCTFail("Expected protocolViolation on mismatched id")
        } catch RpcError.protocolViolation {}

        transport.setHandler { _, body in
            let id = StrictJSON.stringify(body["id"] ?? .null)
            return Data(#"{"jsonrpc":"2.0","id":\#(id),"error":{"code":-32005,"message":"busy"}}"#.utf8)
        }
        do {
            _ = try await client.getAccount(Self.addressA)
            XCTFail("Expected rpcResponse error")
        } catch RpcError.rpcResponse(let code, _) {
            XCTAssertEqual(code, -32005)
        }

        transport.setHandler { _, body in
            let id = body["id"] ?? .null
            return Self.rpcEnvelope(id: id, result: Self.rpcContext(.array([Self.accountJSON(lamports: "18446744073709551616")])))
        }
        do {
            _ = try await client.readVerified([Self.addressA])
            XCTFail("Expected protocolViolation for u64 overflow lamports")
        } catch RpcError.protocolViolation {}
    }

    private static func epochInfoJSON(slot: UInt64, height: UInt64, epoch: UInt64 = 600, slotIndex: UInt64 = 1000, slotsInEpoch: UInt64 = 432_000) -> JSONValue {
        .object([
            "absoluteSlot": .uint64(slot),
            "blockHeight": .uint64(height),
            "epoch": .uint64(epoch),
            "slotIndex": .uint64(slotIndex),
            "slotsInEpoch": .uint64(slotsInEpoch),
        ])
    }

    func testBlockhashExpiryUsesEpochInfoRejectsSlotAsHeightAndTracksProgression() async throws {
        // 1. Both endpoints agree plausibly above lastValidBlockHeight -> .expired
        let transport = StubRpcTransport { endpoint, body in
            let id = body["id"] ?? .null
            let isPrimary = endpoint.host == "rpc.alpha.example"
            return Self.rpcEnvelope(
                id: id,
                result: Self.epochInfoJSON(
                    slot: isPrimary ? 318_000_200 : 318_000_202,
                    height: isPrimary ? 295_000_200 : 295_000_201
                )
            )
        }
        let client = try SolanaRpcClient(endpoint: Self.primary, verificationEndpoint: Self.secondary, transport: transport)
        let (expired, agreedPair) = try await client.checkBlockhashExpiry(lastValidBlockHeight: 295_000_150)
        guard case .expired(let minH, let pH, let sH, _, _, _) = expired else {
            return XCTFail("Expected .expired, got \(expired)")
        }
        XCTAssertEqual(minH, 295_000_200)
        XCTAssertEqual(pH, 295_000_200)
        XCTAssertEqual(sH, 295_000_201)
        XCTAssertNotNil(agreedPair)

        // 2. Both endpoints suffer slot-as-height bug (blockHeight == slot) -> "unknown, ask again", never expired
        transport.setHandler { _, body in
            let id = body["id"] ?? .null
            return Self.rpcEnvelope(
                id: id,
                result: Self.epochInfoJSON(slot: 318_000_200, height: 318_000_200)
            )
        }
        let (slotAsHeight, _) = try await client.checkBlockhashExpiry(lastValidBlockHeight: 295_000_150)
        guard case .unknown(let reason, _, _) = slotAsHeight else {
            return XCTFail("Expected .unknown on slot-as-height, got \(slotAsHeight)")
        }
        XCTAssertEqual(reason, BlockhashExpiry.unknownReason)

        // 3. Straddling endpoints -> "unknown, ask again"
        transport.setHandler { endpoint, body in
            let id = body["id"] ?? .null
            let isPrimary = endpoint.host == "rpc.alpha.example"
            return Self.rpcEnvelope(
                id: id,
                result: Self.epochInfoJSON(
                    slot: isPrimary ? 318_000_160 : 318_000_155,
                    height: isPrimary ? 295_000_151 : 295_000_149
                )
            )
        }
        let (straddle, _) = try await client.checkBlockhashExpiry(lastValidBlockHeight: 295_000_150)
        guard case .unknown(let straddleReason, _, _) = straddle else {
            return XCTFail("Expected .unknown on straddle, got \(straddle)")
        }
        XCTAssertEqual(straddleReason, BlockhashExpiry.unknownReason)

        // 4. Slot gap > 150 -> "unknown, ask again"
        transport.setHandler { endpoint, body in
            let id = body["id"] ?? .null
            let isPrimary = endpoint.host == "rpc.alpha.example"
            return Self.rpcEnvelope(
                id: id,
                result: Self.epochInfoJSON(
                    slot: isPrimary ? 318_000_500 : 318_000_200,
                    height: isPrimary ? 295_000_400 : 295_000_200
                )
            )
        }
        let (wideGap, _) = try await client.checkBlockhashExpiry(lastValidBlockHeight: 295_000_150)
        guard case .unknown(let gapReason, _, _) = wideGap else {
            return XCTFail("Expected .unknown on wide gap, got \(wideGap)")
        }
        XCTAssertEqual(gapReason, BlockhashExpiry.unknownReason)

        // 5. Progression check rejects height regressing vs previous agreed reading
        let prev = try XCTUnwrap(agreedPair)
        transport.setHandler { endpoint, body in
            let id = body["id"] ?? .null
            let isPrimary = endpoint.host == "rpc.alpha.example"
            return Self.rpcEnvelope(
                id: id,
                result: Self.epochInfoJSON(
                    slot: isPrimary ? 318_000_205 : 318_000_206,
                    height: isPrimary ? 295_000_190 : 295_000_202
                )
            )
        }
        let (regressed, _) = try await client.checkBlockhashExpiry(
            lastValidBlockHeight: 295_000_150,
            previousFirst: prev.0,
            previousSecond: prev.1
        )
        guard case .unknown(let regReason, _, _) = regressed else {
            return XCTFail("Expected .unknown on height regression, got \(regressed)")
        }
        XCTAssertEqual(regReason, BlockhashExpiry.unknownReason)

        // 6. Fallback to getSlot + getBlockHeight on -32601 succeeds when plausible
        transport.setHandler { endpoint, body in
            let id = body["id"] ?? .null
            let method = body["method"]?.stringValue ?? ""
            let isPrimary = endpoint.host == "rpc.alpha.example"
            switch method {
            case "getEpochInfo":
                return StrictJSON.encodeData(.object([
                    "jsonrpc": .string("2.0"),
                    "id": id,
                    "error": .object(["code": .number("-32601"), "message": .string("Method not found")]),
                ]), sortedKeys: false)
            case "getSlot":
                return Self.rpcEnvelope(id: id, result: .uint64(isPrimary ? 318_000_210 : 318_000_211))
            case "getBlockHeight":
                return Self.rpcEnvelope(id: id, result: .uint64(isPrimary ? 295_000_210 : 295_000_211))
            default:
                throw RpcError.protocolViolation("Unexpected method \(method)")
            }
        }
        let (fallbackExp, _) = try await client.checkBlockhashExpiry(lastValidBlockHeight: 295_000_150)
        guard case .expired = fallbackExp else {
            return XCTFail("Expected .expired on plausible fallback, got \(fallbackExp)")
        }
    }

    func testReadVerifiedLatestBlockhashRequiresBothEndpointsWithinProtocolWindow() async throws {
        let hashA = Base58.encode(Data(repeating: 0xaa, count: 32))
        let hashB = Base58.encode(Data(repeating: 0xbb, count: 32))

        // 1. Both agree on same blockhash and plausible lastValidBlockHeight
        let transport = StubRpcTransport { endpoint, body in
            let id = body["id"] ?? .null
            let method = body["method"]?.stringValue ?? ""
            let isPrimary = endpoint.host == "rpc.alpha.example"
            switch method {
            case "getEpochInfo":
                return Self.rpcEnvelope(id: id, result: Self.epochInfoJSON(slot: 318_000_010, height: 295_000_010))
            case "getLatestBlockhash":
                return Self.rpcEnvelope(
                    id: id,
                    result: Self.rpcContext(
                        .object([
                            "blockhash": .string(hashA),
                            "lastValidBlockHeight": .uint64(295_000_160),
                        ]),
                        slot: isPrimary ? 318_000_010 : 318_000_011
                    )
                )
            default:
                throw RpcError.protocolViolation("Unexpected method \(method)")
            }
        }
        let client = try SolanaRpcClient(endpoint: Self.primary, verificationEndpoint: Self.secondary, transport: transport)
        let verified = try await client.readVerifiedLatestBlockhash()
        XCTAssertEqual(verified.blockhash, hashA)
        XCTAssertEqual(verified.lastValidBlockHeight, 295_000_160)

        // 2. Deflated lastValidBlockHeight (maxHeight + 1) is rejected before building
        transport.setHandler { _, body in
            let id = body["id"] ?? .null
            let method = body["method"]?.stringValue ?? ""
            if method == "getEpochInfo" {
                return Self.rpcEnvelope(id: id, result: Self.epochInfoJSON(slot: 318_000_010, height: 295_000_010))
            }
            return Self.rpcEnvelope(
                id: id,
                result: Self.rpcContext(
                    .object([
                        "blockhash": .string(hashA),
                        "lastValidBlockHeight": .uint64(295_000_011),
                    ]),
                    slot: 318_000_010
                )
            )
        }
        do {
            _ = try await client.readVerifiedLatestBlockhash()
            XCTFail("Expected deflated lastValidBlockHeight to fail")
        } catch RpcError.protocolViolation {}

        // 3. Different recent blockhashes confirmed by isBlockhashValid on other endpoint
        transport.setHandler { endpoint, body in
            let id = body["id"] ?? .null
            let method = body["method"]?.stringValue ?? ""
            let isPrimary = endpoint.host == "rpc.alpha.example"
            switch method {
            case "getEpochInfo":
                return Self.rpcEnvelope(id: id, result: Self.epochInfoJSON(slot: 318_000_010, height: 295_000_010))
            case "getLatestBlockhash":
                return Self.rpcEnvelope(
                    id: id,
                    result: Self.rpcContext(
                        .object([
                            "blockhash": .string(isPrimary ? hashA : hashB),
                            "lastValidBlockHeight": .uint64(isPrimary ? 295_000_158 : 295_000_160),
                        ]),
                        slot: 318_000_010
                    )
                )
            case "isBlockhashValid":
                return Self.rpcEnvelope(id: id, result: Self.rpcContext(.bool(true), slot: 318_000_011))
            default:
                throw RpcError.protocolViolation("Unexpected method \(method)")
            }
        }
        let crossConfirmed = try await client.readVerifiedLatestBlockhash()
        XCTAssertEqual(crossConfirmed.blockhash, hashA)
        XCTAssertEqual(crossConfirmed.lastValidBlockHeight, 295_000_160) // max(295_000_158, 295_000_010 + 150)

        // 4. Different recent blockhashes when isBlockhashValid returns false on both -> rejected
        transport.setHandler { endpoint, body in
            let id = body["id"] ?? .null
            let method = body["method"]?.stringValue ?? ""
            let isPrimary = endpoint.host == "rpc.alpha.example"
            switch method {
            case "getEpochInfo":
                return Self.rpcEnvelope(id: id, result: Self.epochInfoJSON(slot: 318_000_010, height: 295_000_010))
            case "getLatestBlockhash":
                return Self.rpcEnvelope(
                    id: id,
                    result: Self.rpcContext(
                        .object([
                            "blockhash": .string(isPrimary ? hashA : hashB),
                            "lastValidBlockHeight": .uint64(295_000_160),
                        ]),
                        slot: 318_000_010
                    )
                )
            case "isBlockhashValid":
                return Self.rpcEnvelope(id: id, result: Self.rpcContext(.bool(false), slot: 318_000_011))
            default:
                throw RpcError.protocolViolation("Unexpected method \(method)")
            }
        }
        do {
            _ = try await client.readVerifiedLatestBlockhash()
            XCTFail("Expected disagreeing blockhashes to fail")
        } catch RpcError.protocolViolation {}
    }

    func testReadVerifiedSignatureStatusQueriesBothIndependentEndpoints() async throws {
        let transport = StubRpcTransport { endpoint, body in
            let id = body["id"] ?? .null
            let isPrimary = endpoint.host == "rpc.alpha.example"
            let row: JSONValue = .object([
                "slot": .uint64(702),
                "err": .null,
                "confirmationStatus": .string(isPrimary ? "confirmed" : "finalized"),
            ])
            return Self.rpcEnvelope(id: id, result: Self.rpcContext(.array([row]), slot: 702))
        }
        let client = try SolanaRpcClient(endpoint: Self.primary, verificationEndpoint: Self.secondary, transport: transport)
        let pair = try await client.readVerifiedSignatureStatus(Self.signatureA)
        XCTAssertEqual(pair.primary?.confirmationStatus, .confirmed)
        XCTAssertEqual(pair.secondary?.confirmationStatus, .finalized)
        XCTAssertEqual(pair.endpoints, [Self.primary, Self.secondary])
        XCTAssertEqual(transport.count(forHost: "rpc.alpha.example"), 1)
        XCTAssertEqual(transport.count(forHost: "rpc.beta.test"), 1)
    }
}
