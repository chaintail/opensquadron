@testable import ChainCore
import Foundation
import XCTest

private struct HistoryRPC: RpcTransport {
    static let signer = "4swvkSyeCo58WLqjtGFmofANYVMjnuAuTY4vfLgRRDPB"
    static let target = "2qiVsSdzF6diNGmDpwp4XbWM7jDdVHEKjVq7EnVVVWNE"
    static let mint = "BQFy66vkDSfd7ZHGVHP7WqvPTgNPvaLHqbeuAABwxaAK"
    static let sig = Base58.encode(Data(repeating: 7, count: 64))
    enum Fault {
        case none, offset, inconsistent, missing, wrongAddress, wrongSignature, wrongSlot, changedMint
        case failed, badAmount, missingTokenHistory, duplicate
    }
    let fault: Fault
    func reader() throws -> ActivityReader {
        ActivityReader(rpc: try SolanaRpcClient(
            endpoint: "https://alpha.test", verificationEndpoint: "https://beta.example", transport: self
        ))
    }
    func post(endpoint: URL, body: Data) async throws -> Data {
        let request = try StrictJSON.parse(body)
        let options = request["params"]?.arrayValue ?? []
        let secondary = endpoint.host == "beta.example"
        guard options.last?["commitment"] == .string("finalized") else { throw ActivityReadError.malformed }
        func reply(_ value: JSONValue) -> Data {
            StrictJSON.encodeData(.object(["jsonrpc": .string("2.0"), "id": request["id"] ?? .null, "result": value]))
        }
        let error: JSONValue = fault == .failed ? .object(["InstructionError": .array([.int(0), .string("Custom")])]) : .null
        switch request["method"]?.stringValue {
        case "getSignaturesForAddress":
            guard options.first == .string(Self.target), options.last?["limit"] == .int(20) else { throw ActivityReadError.malformed }
            func row(_ signature: String) -> JSONValue {
                .object([
                    "signature": .string(signature), "slot": .int(200), "err": error, "blockTime": .int(1_700_000_000),
                    "confirmationStatus": .string("finalized")
                ])
            }
            var list = [row(Self.sig)]
            if fault == .offset && secondary { list.insert(row(Base58.encode(Data(repeating: 5, count: 64))), at: 0) }
            if fault == .duplicate { list.append(row(Self.sig)) }
            return reply(.array(list))
        case "getTransaction":
            guard options.first == .string(Self.sig), options.last?["encoding"] == .string("json"),
                  options.last?["maxSupportedTransactionVersion"] == .int(1) else { throw ActivityReadError.malformed }
            if fault == .missing && secondary { return reply(.null) }
            let amount = fault == .badAmount ? "9e9" : "9007199254740993"
            let delta: UInt64 = fault == .inconsistent && secondary ? 1 : 0
            let owner = fault == .wrongAddress ? Self.mint : Self.target
            func token(_ raw: String, _ mint: String) -> JSONValue {
                .object([
                    "accountIndex": .int(2), "mint": .string(mint), "owner": .string(owner),
                    "uiTokenAmount": .object(["amount": .string(raw), "decimals": .int(6), "uiAmount": .int(0)])
                ])
            }
            var meta: [String: JSONValue] = [
                "err": error, "fee": .int(5_000),
                "loadedAddresses": .object(["writable": .array([.string(owner)]), "readonly": .array([])]),
                "preBalances": .array([.uint64(UInt64.max), .int(0), .int(1)]),
                "postBalances": .array([.uint64(UInt64.max - 5_000 - delta), .int(0), .int(1)])
            ]
            if fault != .missingTokenHistory {
                meta["preTokenBalances"] = .array([token("1", Self.mint)])
                meta["postTokenBalances"] = .array([token(
                    fault == .failed ? "1" : amount, fault == .changedMint ? Self.signer : Self.mint
                )])
            }
            // Top-level proposal_approve from packages/vectors/out/squads/ix.json.
            let ix: JSONValue = .object([
                "programIdIndex": .int(1), "accounts": .array([.int(0), .int(2)]),
                "data": .string(Base58.encode(try ByteCodec.hexDecode("9025a488bcd82af800")))
            ])
            let message: JSONValue = .object([
                "header": .object(["numRequiredSignatures": .int(1), "numReadonlySignedAccounts": .int(0),
                                  "numReadonlyUnsignedAccounts": .int(1)]), "instructions": .array([ix]),
                "recentBlockhash": .string(Self.mint),
                "addressTableLookups": .array([.object(["accountKey": .string(Self.mint),
                    "writableIndexes": .array([.int(3)]), "readonlyIndexes": .array([])])]),
                "accountKeys": .array([.string(Self.signer), .string(SquadsPda.programId)])
            ])
            let tx: JSONValue = .object([
                "message": message, "signatures": .array([.string(fault == .wrongSignature ? "wrong" : Self.sig)])
            ])
            return reply(.object([
                "meta": .object(meta), "transaction": tx, "version": .int(0), "slot": .int(fault == .wrongSlot ? 201 : 200),
                "blockTime": .int(1_700_000_000)
            ]))
        default: throw RpcError.protocolViolation("History must stay read-only")
        }
    }
}

final class VerifiedActivityTests: XCTestCase {
    func testFinalizedHistoryIncludesOnlyMatchingRowsAndExactDeltaForLoadedAccount() async throws {
        let reader = try HistoryRPC(fault: .offset).reader()
        let page = try await reader.page(address: HistoryRPC.target)
        XCTAssertTrue(page.incomplete)
        XCTAssertEqual(page.entries.map(\.signature), [HistoryRPC.sig])
        XCTAssertNil(page.before)
        let detail = try await reader.detail(XCTUnwrap(page.entries.first))
        XCTAssertEqual(detail.operations, ["Approve"])
        XCTAssertEqual(detail.format, .v0)
        XCTAssertNil(detail.config)
        XCTAssertEqual(detail.feeLamports, 5_000)
        XCTAssertEqual(detail.signers, [HistoryRPC.signer])
        XCTAssertEqual(detail.changes.map(\.account), [HistoryRPC.signer, HistoryRPC.target])
        XCTAssertEqual(detail.changes.map(\.amountText), ["−0.000005", "+9007199254.740992"])
        XCTAssertEqual(detail.changes.last?.after, 9_007_199_254_740_993)
    }

    func testFailedAttemptRetainsFailureAndNetworkFee() async throws {
        let reader = try HistoryRPC(fault: .failed).reader()
        let page = try await reader.page(address: HistoryRPC.target)
        let entry = try XCTUnwrap(page.entries.first)
        XCTAssertTrue(entry.failed)
        let detail = try await reader.detail(entry)
        XCTAssertEqual(detail.changes.count, 1)
        XCTAssertEqual(detail.changes.first?.amount, 5_000)
    }

    func testMissingTokenRecordsAreFlagged() async throws {
        let reader = try HistoryRPC(fault: .missingTokenHistory).reader()
        let page = try await reader.page(address: HistoryRPC.target)
        let detail = try await reader.detail(XCTUnwrap(page.entries.first))
        XCTAssertFalse(detail.tokenBalancesAvailable)
    }

    func testMalformedOrMismatchedHistoryIsNeverPresentedAsVerified() async throws {
        for fault: HistoryRPC.Fault in [
            .duplicate, .inconsistent, .missing, .wrongAddress, .wrongSignature, .wrongSlot, .changedMint, .badAmount
        ] {
            let reader = try HistoryRPC(fault: fault).reader()
            do {
                let page = try await reader.page(address: HistoryRPC.target)
                _ = try await reader.detail(XCTUnwrap(page.entries.first))
                XCTFail("Accepted \(fault)")
            } catch {}
        }
    }
}
