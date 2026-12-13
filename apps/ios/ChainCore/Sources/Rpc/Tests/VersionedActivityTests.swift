@testable import ChainCore
import CryptoKit
import Foundation
import XCTest

private struct HistoryPair: RpcTransport {
    let first: JSONValue
    let second: JSONValue

    func post(endpoint: URL, body: Data) async throws -> Data {
        let request = try StrictJSON.parse(body)
        let params = request["params"]?.arrayValue ?? []
        guard request["method"] == .string("getTransaction"),
              params.last?["encoding"] == .string("json"),
              params.last?["commitment"] == .string("finalized"),
              params.last?["maxSupportedTransactionVersion"] == .int(1)
        else { throw ActivityReadError.malformed }
        return StrictJSON.encodeData(.object([
            "jsonrpc": .string("2.0"), "id": request["id"] ?? .null,
            "result": endpoint.host == "secondary.test" ? second : first
        ]))
    }

    func read(_ entry: ActivityEntry) async throws -> ActivityDetail {
        let rpc = try SolanaRpcClient(
            endpoint: "https://alpha.example", verificationEndpoint: "https://secondary.test", transport: self
        )
        return try await ActivityReader(rpc: rpc).detail(entry)
    }
}

private struct HistoryExample {
    typealias Fields = [String: JSONValue]
    var result, tx, message, meta: Fields
    let entry: ActivityEntry

    var payload: JSONValue {
        var output = result
        var transaction = tx
        transaction["message"] = .object(message)
        output["transaction"] = .object(transaction)
        output["meta"] = .object(meta)
        return .object(output)
    }

    init() throws {
        let sample = try StrictJSON.parse(V1ActivityVector.result)
        let transaction = try XCTUnwrap(sample["transaction"])
        let msg = try XCTUnwrap(transaction["message"])
        let keys = try XCTUnwrap(msg["accountKeys"]?.arrayValue)
        let signature = try XCTUnwrap(transaction["signatures"]?.arrayValue?.first?.stringValue)
        entry = try ActivityEntry(address: XCTUnwrap(keys.first?.stringValue), signature: signature,
                                  slot: 91_234, timestamp: nil, error: .null)
        result = try XCTUnwrap(sample.objectValue)
        tx = try XCTUnwrap(transaction.objectValue)
        message = try XCTUnwrap(msg.objectValue)
        meta = try XCTUnwrap(sample["meta"]?.objectValue)
        meta["fee"] = .uint64(9_007_199_254_750_993)
        let unchanged = Array(repeating: JSONValue.int(0), count: keys.count - 1)
        meta["preBalances"] = .array([.uint64(10_000_000_000_000_000)] + unchanged)
        meta["postBalances"] = .array([.uint64(992_800_745_249_007)] + unchanged)
    }

    mutating func set(_ name: String, _ value: JSONValue?) throws {
        var fields = try XCTUnwrap(message["transactionConfig"]?.objectValue)
        fields[name] = value
        message["transactionConfig"] = .object(fields)
    }

    func detail() throws -> ActivityDetail { try ActivityReader.parse(payload, entry: entry) }
}

final class VersionedActivityTests: XCTestCase {
    func testKitV1ExactSignedConfigurationAndConflictingNoOp() async throws {
        let row = try HistoryExample()
        let payload = row.payload
        let detail = try await HistoryPair(first: payload, second: payload).read(row.entry)
        let config = try XCTUnwrap(detail.config)
        XCTAssertEqual(detail.format, .v1)
        XCTAssertEqual(detail.signers.count, 2)
        XCTAssertEqual(config.priorityFee, 9_007_199_254_740_993)
        XCTAssertEqual(detail.feeLamports, 9_007_199_254_750_993)
        XCTAssertEqual(detail.changes.first?.amount, detail.feeLamports)
        XCTAssertEqual(config.computeUnitLimit, 300_000)
        XCTAssertEqual(config.heapSize, 65_536)
        XCTAssertEqual(config.loadedAccountsDataSizeLimit, 64_000_000)
        let wire = try ByteCodec.decodeCanonicalBase64(V1ActivityVector.packet)
        XCTAssertEqual(ByteCodec.sha256Hex(wire), V1ActivityVector.sha256)
        XCTAssertThrowsError(try WebsiteTransaction(wire: wire, vault: row.entry.address))
    }

    func testBothProvidersMustReturnTheSameMessageVersionAndAllSignatures() async throws {
        let reference = try HistoryExample()
        for change in 0...5 {
            var other = reference
            switch change {
            case 0: try other.set("priorityFee", .uint64(9_007_199_254_740_992))
            case 1: other.result["version"] = .int(0)
            case 2: other.message["recentBlockhash"] = .string(DecodePrograms.system)
            case 3: other.tx["signatures"] = .array([.string(reference.entry.signature), .string(reference.entry.signature)])
            case 4: other.meta["loadedAddresses"] = .object(["writable": .array([.string(DecodePrograms.system)]), "readonly": .array([])])
            default: other.message["instructions"] = .array([])
            }
            XCTAssertNotEqual(other.payload, reference.payload)
            do {
                _ = try await HistoryPair(first: reference.payload, second: other.payload).read(reference.entry)
                XCTFail("Accepted divergent v1 provider \(change)")
            } catch { XCTAssertEqual(error as? ActivityReadError, .disagreement) }
        }
    }

    func testTwoCopiesCannotForgeSignedConfigMessageOrCosigner() throws {
        let reference = try HistoryExample()
        for change in 0...9 {
            var other = reference
            switch change {
            case 0: try other.set("priorityFee", .uint64(9_007_199_254_740_992))
            case 1: other.message["recentBlockhash"] = .string(DecodePrograms.system)
            case 2: other.tx["signatures"] = .array([.string(reference.entry.signature), .string(reference.entry.signature)])
            case 3: other.message["instructions"] = .array([])
            case 4: other.message["addressTableLookups"] = .array([])
            case 5: other.message["transactionConfig"] = nil
            case 6: other.message["transactionConfig"] = .null
            case 7: other.result["version"] = .int(2)
            case 8: other.result["version"] = nil
            default: other.meta["loadedAddresses"] = .object(["writable": .array([.string(DecodePrograms.system)]), "readonly": .array([])])
            }
            XCTAssertThrowsError(try other.detail(), "Accepted altered v1 row \(change)")
        }
    }

    func testEveryConfigKeyRequiredEvenWhenUnsetAndEveryIntegerIsExact() throws {
        let row = try HistoryExample()
        let keys = ["computeUnitLimit", "heapSize", "loadedAccountsDataSizeLimit", "priorityFee"]
        for name in keys {
            let beyond: JSONValue = .number(name == "priorityFee" ? "18446744073709551616" : "4294967296")
            for value: JSONValue? in [nil, .string("1"), .bool(false), .number("-1"), .number("1e3"), .number("1.5"), beyond] {
                var broken = row
                try broken.set(name, value)
                XCTAssertThrowsError(try ActivityTransactionConfig(broken.message["transactionConfig"]))
            }
        }
        var max = row
        try max.set("computeUnitLimit", .uint64(UInt64(UInt32.max)))
        try max.set("priorityFee", .uint64(UInt64.max))
        let config = try ActivityTransactionConfig(max.message["transactionConfig"])
        XCTAssertEqual(config.priorityFee, UInt64.max)
        XCTAssertEqual(config.computeUnitLimit, UInt32.max)
        try max.set("anotherFee", .null)
        XCTAssertThrowsError(try ActivityTransactionConfig(max.message["transactionConfig"]))
        for name in keys { try max.set(name, .null) }
        try max.set("anotherFee", nil)
        let unset = try ActivityTransactionConfig(max.message["transactionConfig"])
        XCTAssertNil(unset.priorityFee)
        XCTAssertNil(unset.heapSize)
        XCTAssertNil(unset.loadedAccountsDataSizeLimit)
        XCTAssertNil(unset.computeUnitLimit)
    }

    func testOnlyV1AllowsFourKiBAndEveryConfigKeyCanBeAbsentOnWire() throws {
        // Test-only zero lifetime and throw-away key. Two inline keys,
        // one fixed instruction header, no config values and a tail signature.
        for delta in [0, 1] {
            var row = try HistoryExample()
            let signer = Curve25519.Signing.PrivateKey()
            let payer = signer.publicKey.rawRepresentation
            let dataCount = 4_096 - 42 - 64 - 4 - 64 + delta
            let program = Data(repeating: 0, count: 32)
            var bytes = Data([129, 1, 0, 1, 0, 0, 0, 0]) + program + Data([1, 2]) + payer + program
            bytes.append(contentsOf: [1, 0, UInt8(dataCount & 255), UInt8(dataCount >> 8)])
            bytes.append(Data(repeating: 0, count: dataCount))
            let id = Base58.encode(try signer.signature(for: bytes))
            let address = Base58.encode(payer)
            let entry = ActivityEntry(address: address, signature: id, slot: 91_234, timestamp: nil, error: .null)
            row.tx["signatures"] = .array([.string(id)])
            row.message["accountKeys"] = .array([.string(address), .string(DecodePrograms.system)])
            row.message["header"] = .object(["numRequiredSignatures": .int(1), "numReadonlySignedAccounts": .int(0),
                                             "numReadonlyUnsignedAccounts": .int(1)])
            row.message["recentBlockhash"] = .string(DecodePrograms.system)
            row.message["transactionConfig"] = .object([
                "computeUnitLimit": .null, "heapSize": .null, "loadedAccountsDataSizeLimit": .null, "priorityFee": .null
            ])
            row.message["instructions"] = .array([.object([
                "programIdIndex": .int(1), "accounts": .array([]), "data": .string(String(repeating: "1", count: dataCount))
            ])])
            row.meta["preBalances"] = .array([.int(5_000), .int(0)])
            row.meta["postBalances"] = .array([.int(0), .int(0)])
            row.meta["fee"] = .int(5_000)
            if delta == 0 {
                let detail = try ActivityReader.parse(row.payload, entry: entry)
                XCTAssertNil(try XCTUnwrap(detail.config).priorityFee)
            } else {
                XCTAssertThrowsError(try ActivityReader.parse(row.payload, entry: entry))
            }
            row.message["transactionConfig"] = nil
            row.result["version"] = .string("legacy")
            XCTAssertThrowsError(try ActivityReader.parse(row.payload, entry: entry))
            row.result["version"] = .int(0)
            row.message["addressTableLookups"] = .array([])
            XCTAssertThrowsError(try ActivityReader.parse(row.payload, entry: entry))
        }
    }

    func testOlderFormatsNeverBorrowV1ConfigOrOldLookupMetadata() throws {
        for v0 in [false, true] {
            var row = try HistoryExample()
            row.result["version"] = v0 ? .int(0) : .string("legacy")
            if v0 { row.message["addressTableLookups"] = .array([]) }
            XCTAssertThrowsError(try row.detail())
            row.message["transactionConfig"] = .null
            XCTAssertThrowsError(try row.detail())
            row.message["transactionConfig"] = nil
            let detail = try row.detail()
            XCTAssertEqual(detail.format, v0 ? .v0 : .legacy)
            XCTAssertNil(detail.config)
            row.message["addressTableLookups"] = .array([.object([
                "accountKey": .string(DecodePrograms.system), "writableIndexes": .array([.int(0)]),
                "readonlyIndexes": .array([])
            ])])
            XCTAssertThrowsError(try row.detail())
        }
    }
}
