import ChainCore
import Foundation
import XCTest

private final class ClockStubTransport: RpcTransport, @unchecked Sendable {
    typealias Handler = @Sendable (URL, JSONValue) throws -> Data

    private let lock = NSLock()
    private var handler: Handler
    private var recorded: [(endpoint: URL, body: JSONValue)] = []

    init(_ handler: @escaping Handler) {
        self.handler = handler
    }

    var requests: [(endpoint: URL, body: JSONValue)] {
        lock.withLock { recorded }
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

final class ClockAgreementTests: XCTestCase {
    private static let primary = "https://rpc.alpha.example/rpc"
    private static let secondary = "https://rpc.beta.test/rpc"
    private static let otherAddress = "11111111111111111111111111111111"

    // Vectors mirrored from `packages/solana/test/qa03a.test.ts`.
    private static let baseSlot: UInt64 = 1000
    private static let baseEpoch: UInt64 = 700
    private static let baseUnix: Int64 = 1_800_000_000

    private static func clockData(
        slot: UInt64,
        unix: Int64,
        epoch: UInt64 = baseEpoch
    ) -> Data {
        var data = Data(count: 40)
        var s = slot.littleEndian
        var epochStart = (unix &- 100).littleEndian
        var ep = epoch.littleEndian
        var leaderEp = (epoch &+ 1).littleEndian
        var ts = unix.littleEndian
        withUnsafeBytes(of: &s) { data.replaceSubrange(0..<8, with: $0) }
        withUnsafeBytes(of: &epochStart) { data.replaceSubrange(8..<16, with: $0) }
        withUnsafeBytes(of: &ep) { data.replaceSubrange(16..<24, with: $0) }
        withUnsafeBytes(of: &leaderEp) { data.replaceSubrange(24..<32, with: $0) }
        withUnsafeBytes(of: &ts) { data.replaceSubrange(32..<40, with: $0) }
        return data
    }

    private static func clockAccount(
        slot: UInt64 = baseSlot,
        unix: Int64 = baseUnix,
        epoch: UInt64 = baseEpoch,
        address: String = ClockAgreement.clockSysvar,
        owner: String = ClockAgreement.sysvarOwner,
        executable: Bool = false,
        rawData: Data? = nil,
        dataB64Override: String? = nil,
        contextSlot: UInt64 = baseSlot
    ) -> RpcAccountInfo {
        let b64 = dataB64Override ?? (rawData ?? clockData(slot: slot, unix: unix, epoch: epoch)).base64EncodedString()
        return RpcAccountInfo(
            address: address,
            owner: owner,
            lamports: "1169280",
            executable: executable,
            dataB64: b64,
            slot: contextSlot
        )
    }

    private static func rpcEnvelope(id: JSONValue, result: JSONValue) -> Data {
        StrictJSON.encodeData(.object([
            "jsonrpc": .string("2.0"),
            "id": id,
            "result": result,
        ]), sortedKeys: false)
    }

    private static func rpcContext(_ value: JSONValue, slot: UInt64) -> JSONValue {
        .object([
            "context": .object(["slot": .uint64(slot)]),
            "value": value,
        ])
    }

    private static func accountJSON(
        data: Data,
        owner: String = ClockAgreement.sysvarOwner,
        executable: Bool = false
    ) -> JSONValue {
        .object([
            "data": .array([.string(data.base64EncodedString()), .string("base64")]),
            "owner": .string(owner),
            "lamports": .number("1169280"),
            "executable": .bool(executable),
            "rentEpoch": .number("0"),
        ])
    }

    // MARK: - Pure clockAgreement & clockOf tests

    func testClockAgreementWithinToleranceAndSwappedEndpoints() {
        let earlier = Self.clockAccount(slot: 1000, unix: 1_800_000_000, epoch: 700)
        let later = Self.clockAccount(slot: 1001, unix: 1_800_000_001, epoch: 700)
        let expected = RpcClock(slot: 1000, epoch: 700, unixTimestamp: 1_800_000_000)

        XCTAssertEqual(clockAgreement(earlier, later), expected)
        XCTAssertEqual(clockAgreement(later, earlier), expected)
    }

    func testClockAgreementAtExactTolerancesBothDirections() {
        let base = Self.clockAccount(slot: 1000, unix: 1_800_000_000, epoch: 700)
        let expectedBase = RpcClock(slot: 1000, epoch: 700, unixTimestamp: 1_800_000_000)

        // Slot behind by exact tolerance (150)
        let slotEdge = Self.clockAccount(slot: 1150, unix: 1_800_000_001, epoch: 700)
        XCTAssertEqual(clockAgreement(base, slotEdge), expectedBase)
        XCTAssertEqual(clockAgreement(slotEdge, base), expectedBase)

        // Timestamp behind by exact tolerance (150 s)
        let timeEdge = Self.clockAccount(slot: 1001, unix: 1_800_000_150, epoch: 700)
        XCTAssertEqual(clockAgreement(base, timeEdge), expectedBase)
        XCTAssertEqual(clockAgreement(timeEdge, base), expectedBase)

        // Both slot and timestamp behind by exact tolerance (150 / 150 s)
        let bothEdge = Self.clockAccount(slot: 1150, unix: 1_800_000_150, epoch: 700)
        XCTAssertEqual(clockAgreement(base, bothEdge), expectedBase)
        XCTAssertEqual(clockAgreement(bothEdge, base), expectedBase)
    }

    func testClockAgreementTieBreakingAndTimestampPrecedence() {
        // Equal timestamp: chooses the smaller slot regardless of argument order.
        let lowSlot = Self.clockAccount(slot: 1000, unix: 1_800_000_000, epoch: 700)
        let highSlot = Self.clockAccount(slot: 1050, unix: 1_800_000_000, epoch: 700)
        let expectedLow = RpcClock(slot: 1000, epoch: 700, unixTimestamp: 1_800_000_000)
        XCTAssertEqual(clockAgreement(lowSlot, highSlot), expectedLow)
        XCTAssertEqual(clockAgreement(highSlot, lowSlot), expectedLow)

        // Earlier timestamp wins even if its slot is higher (within tolerance).
        let earlierTsHigherSlot = Self.clockAccount(slot: 1005, unix: 1_800_000_000, epoch: 700)
        let laterTsLowerSlot = Self.clockAccount(slot: 1000, unix: 1_800_000_001, epoch: 700)
        let expectedEarlierTs = RpcClock(slot: 1005, epoch: 700, unixTimestamp: 1_800_000_000)
        XCTAssertEqual(clockAgreement(earlierTsHigherSlot, laterTsLowerSlot), expectedEarlierTs)
        XCTAssertEqual(clockAgreement(laterTsLowerSlot, earlierTsHigherSlot), expectedEarlierTs)

        // Negative unixTimestamp within JS safe integer bounds matches TypeScript safe().
        let negEarlier = Self.clockAccount(slot: 1000, unix: -10, epoch: 0)
        let negLater = Self.clockAccount(slot: 1001, unix: -5, epoch: 0)
        let expectedNeg = RpcClock(slot: 1000, epoch: 0, unixTimestamp: -10)
        XCTAssertEqual(clockAgreement(negEarlier, negLater), expectedNeg)
        XCTAssertEqual(clockAgreement(negLater, negEarlier), expectedNeg)
    }

    func testClockAgreementRejectsExcessiveSlotOrTimestampGap() {
        let base = Self.clockAccount(slot: 1000, unix: 1_800_000_000, epoch: 700)

        let slotTooFar = Self.clockAccount(slot: 1151, unix: 1_800_000_001, epoch: 700)
        XCTAssertNil(clockAgreement(base, slotTooFar))
        XCTAssertNil(clockAgreement(slotTooFar, base))

        let timeTooFar = Self.clockAccount(slot: 1001, unix: 1_800_000_151, epoch: 700)
        XCTAssertNil(clockAgreement(base, timeTooFar))
        XCTAssertNil(clockAgreement(timeTooFar, base))
    }

    func testClockAgreementRejectsMalformedSysvarAndMetadata() {
        let valid = Self.clockAccount(slot: 1000, unix: 1_800_000_000, epoch: 700)
        let unsafeU64: UInt64 = ClockAgreement.maxSafeInteger + 1
        let unsafePosI64: Int64 = ClockAgreement.maxSafeSignedInteger + 1
        let unsafeNegI64: Int64 = ClockAgreement.minSafeSignedInteger - 1

        let badCases: [(String, RpcAccountInfo?)] = [
            ("missing", nil),
            ("wrong address", Self.clockAccount(address: Self.otherAddress)),
            ("wrong owner", Self.clockAccount(owner: Self.otherAddress)),
            ("executable", Self.clockAccount(executable: true)),
            ("short 32 bytes", Self.clockAccount(rawData: Data(count: 32))),
            ("empty 0 bytes", Self.clockAccount(rawData: Data())),
            ("long 41 bytes", Self.clockAccount(rawData: Data(count: 41))),
            ("non-canonical base64", Self.clockAccount(dataB64Override: "AQ")),
            ("invalid base64", Self.clockAccount(dataB64Override: "not-valid-base64!!!")),
            ("slot exceeds maxSafeInteger", Self.clockAccount(slot: unsafeU64)),
            ("epoch exceeds maxSafeInteger", Self.clockAccount(epoch: unsafeU64)),
            ("unixTimestamp exceeds maxSafeSignedInteger", Self.clockAccount(unix: unsafePosI64)),
            ("unixTimestamp below minSafeSignedInteger", Self.clockAccount(unix: unsafeNegI64)),
        ]

        for (label, bad) in badCases {
            XCTAssertNil(clockAgreement(valid, bad), "Expected nil for \(label) on second leg")
            XCTAssertNil(clockAgreement(bad, valid), "Expected nil for \(label) on first leg")
            XCTAssertNil(ClockAgreement.clockOf(bad), "Expected clockOf nil for \(label)")
        }
        XCTAssertNil(clockAgreement(nil, nil))
    }

    // MARK: - SolanaRpcClient.readClock tests (mirroring packages/solana/test/qa03a.test.ts)

    func testReadClockAgreesOneSlotApartBothOrdersAndPicksEarlier() async throws {
        let pairs: [((UInt64, Int64), (UInt64, Int64))] = [
            ((1000, 1_800_000_000), (1001, 1_800_000_001)),
            ((1001, 1_800_000_001), (1000, 1_800_000_000)),
        ]

        for (firstLeg, secondLeg) in pairs {
            let transport = ClockStubTransport { endpoint, body in
                let id = body["id"] ?? .null
                let params = try XCTUnwrap(body["params"]?.arrayValue)
                XCTAssertEqual(params[0], .array([.string(ClockAgreement.clockSysvar)]))
                let isPrimary = endpoint.host == "rpc.alpha.example"
                let leg = isPrimary ? firstLeg : secondLeg
                let minSlot = params[1]["minContextSlot"]?.numberLexeme.flatMap(UInt64.init) ?? 0
                let ctxSlot = max(1000, minSlot)
                return Self.rpcEnvelope(
                    id: id,
                    result: Self.rpcContext(
                        .array([Self.accountJSON(data: Self.clockData(slot: leg.0, unix: leg.1))]),
                        slot: ctxSlot
                    )
                )
            }
            let client = try SolanaRpcClient(
                endpoint: Self.primary,
                verificationEndpoint: Self.secondary,
                transport: transport
            )
            let result = try await client.readClock()

            XCTAssertTrue(result.read.match)
            XCTAssertEqual(result.read.endpoints, [Self.primary, Self.secondary])
            XCTAssertEqual(result.read.slots, [1000, 1000])
            XCTAssertEqual(result.clock, RpcClock(slot: 1000, epoch: 700, unixTimestamp: 1_800_000_000))
            XCTAssertEqual(transport.requests.count, 2)
            XCTAssertEqual(transport.requests.map(\.endpoint.absoluteString), [Self.primary, Self.secondary])
            for req in transport.requests {
                XCTAssertEqual(req.body["method"], .string("getMultipleAccounts"))
                XCTAssertEqual(req.body["params"]?.arrayValue?[1]["commitment"], .string("confirmed"))
            }
        }
    }

    func testReadVerifiedStillComparesClockByteForByte() async throws {
        let transport = ClockStubTransport { endpoint, body in
            let id = body["id"] ?? .null
            let isPrimary = endpoint.host == "rpc.alpha.example"
            let data = isPrimary
                ? Self.clockData(slot: 1000, unix: 1_800_000_000)
                : Self.clockData(slot: 1001, unix: 1_800_000_001)
            return Self.rpcEnvelope(
                id: id,
                result: Self.rpcContext(.array([Self.accountJSON(data: data)]), slot: 1000)
            )
        }
        let client = try SolanaRpcClient(
            endpoint: Self.primary,
            verificationEndpoint: Self.secondary,
            transport: transport
        )
        do {
            _ = try await client.readVerified([ClockAgreement.clockSysvar])
            XCTFail("Expected readVerified to continue comparing Clock sysvar byte-for-byte")
        } catch let mismatch as VerificationMismatchError {
            XCTAssertFalse(mismatch.read.match)
            XCTAssertEqual(mismatch.read.endpoints, [Self.primary, Self.secondary])
        }
    }

    func testReadClockRejectsContextSlotGapAndOutOfRuleClocks() async throws {
        // Context slot gap 150 succeeds.
        let edgeCtxTransport = ClockStubTransport { endpoint, body in
            let id = body["id"] ?? .null
            let ctxSlot: UInt64 = endpoint.host == "rpc.alpha.example" ? 1000 : 1150
            return Self.rpcEnvelope(
                id: id,
                result: Self.rpcContext(
                    .array([Self.accountJSON(data: Self.clockData(slot: 1000, unix: 1_800_000_000))]),
                    slot: ctxSlot
                )
            )
        }
        let edgeClient = try SolanaRpcClient(
            endpoint: Self.primary,
            verificationEndpoint: Self.secondary,
            transport: edgeCtxTransport
        )
        let edgeResult = try await edgeClient.readClock()
        XCTAssertTrue(edgeResult.read.match)
        XCTAssertEqual(edgeResult.read.slots, [1000, 1150])

        // Context slot gap 151 throws protocolViolation (matching TS qa03a.test.ts).
        let badCtxTransport = ClockStubTransport { endpoint, body in
            let id = body["id"] ?? .null
            let ctxSlot: UInt64 = endpoint.host == "rpc.alpha.example" ? 1000 : 1151
            return Self.rpcEnvelope(
                id: id,
                result: Self.rpcContext(
                    .array([Self.accountJSON(data: Self.clockData(slot: 1000, unix: 1_800_000_000))]),
                    slot: ctxSlot
                )
            )
        }
        let badCtxClient = try SolanaRpcClient(
            endpoint: Self.primary,
            verificationEndpoint: Self.secondary,
            transport: badCtxTransport
        )
        do {
            _ = try await badCtxClient.readClock()
            XCTFail("Expected protocolViolation for context slot gap 151")
        } catch RpcError.protocolViolation(let detail) {
            XCTAssertTrue(detail.contains("slot gap"), "Unexpected error: \(detail)")
        }

        // Clocks outside clockAgreement yield match=false and clock=nil.
        let rejectionCases: [(String, JSONValue)] = [
            ("seconds gap 151", Self.accountJSON(data: Self.clockData(slot: 1001, unix: 1_800_000_151))),
            ("clock slot gap 151", Self.accountJSON(data: Self.clockData(slot: 1151, unix: 1_800_000_001))),
            ("wrong owner", Self.accountJSON(data: Self.clockData(slot: 1001, unix: 1_800_000_001), owner: Self.otherAddress)),
            ("executable", Self.accountJSON(data: Self.clockData(slot: 1001, unix: 1_800_000_001), executable: true)),
            ("missing", .null),
            ("short 32-byte payload", Self.accountJSON(data: Data(count: 32))),
        ]

        for (label, secondRow) in rejectionCases {
            let transport = ClockStubTransport { endpoint, body in
                let id = body["id"] ?? .null
                let row: JSONValue = endpoint.host == "rpc.alpha.example"
                    ? Self.accountJSON(data: Self.clockData(slot: 1000, unix: 1_800_000_000))
                    : secondRow
                return Self.rpcEnvelope(id: id, result: Self.rpcContext(.array([row]), slot: 1000))
            }
            let client = try SolanaRpcClient(
                endpoint: Self.primary,
                verificationEndpoint: Self.secondary,
                transport: transport
            )
            let result = try await client.readClock()
            XCTAssertFalse(result.read.match, label)
            XCTAssertNil(result.clock, label)
            XCTAssertEqual(result.read.endpoints, [Self.primary, Self.secondary], label)
        }
    }

    func testReadClockEnforcesSigningCommitmentAndEndpointIndependence() async throws {
        let transport = ClockStubTransport { _, _ in
            XCTFail("Transport must not be called when signing-read rules fail")
            return Data()
        }

        let client = try SolanaRpcClient(
            endpoint: Self.primary,
            verificationEndpoint: Self.secondary,
            transport: transport
        )
        do {
            _ = try await client.readClock(commitment: .processed)
            XCTFail("Expected invalidArgument for processed commitment")
        } catch RpcError.invalidArgument {}

        let sameDomain = try SolanaRpcClient(
            endpoint: "https://a.one.example/",
            verificationEndpoint: "https://b.one.example/",
            transport: transport
        )
        do {
            _ = try await sameDomain.readClock()
            XCTFail("Expected sameProviderDomain for shared domain")
        } catch RpcError.sameProviderDomain {}

        let singleEndpoint = try SolanaRpcClient(
            endpoint: Self.primary,
            verificationEndpoint: nil,
            transport: transport
        )
        do {
            _ = try await singleEndpoint.readClock()
            XCTFail("Expected missingVerificationEndpoint")
        } catch RpcError.missingVerificationEndpoint {}

        XCTAssertTrue(transport.requests.isEmpty)
    }
}
