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
}
